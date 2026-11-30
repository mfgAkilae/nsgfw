import Fastify from "fastify";
import { openDatabase, ruleWorkspace } from "@nsgfw/db";
import { expect, it, vi } from "vitest";
import { ruleRoutes } from "../src/rule-routes.js";

vi.mock("@nsgfw/db", async (load) => ({
  ...(await load<typeof import("@nsgfw/db")>()),
  ruleWorkspace: vi.fn(),
}));
vi.mock("../src/preview-pool.js", () => ({ startPreviewPool: vi.fn() }));

it("rejects queued Rule PUTs on shutdown while active edits finish", async () => {
  const app = Fastify();
  const db = openDatabase("postgresql://localhost/unused");
  const origin = "https://console.example.test";
  ruleRoutes(
    app,
    {
      db,
      origin,
      tenantId: "tenant",
      accessContact: "",
      identityProvider: {
        authorizationUrl: vi.fn(),
        redeem: vi.fn(),
      },
    },
    () =>
      Promise.resolve({
        actor: { id: "editor", name: "Editor", sessionHash: "session" },
        grants: [{ scope: "instance", role: "editor" as const }],
      }),
    vi.fn(),
  );
  let finishEdits!: () => void;
  const activeEdits = new Promise<void>((resolve) => {
    finishEdits = resolve;
  });
  vi.mocked(ruleWorkspace).mockImplementation(async () => {
    await activeEdits;
    return { status: 204 };
  });
  await app.ready();
  const put = (id: number) =>
    app
      .inject({
        method: "PUT",
        url: "/api/rules/" + String(id),
        headers: { origin },
        payload: { token: "token", verb: "edit", rule: {} },
      })
      .then((response) => response);
  const active = Array.from({ length: 4 }, (_, i) => put(i));
  let closing: Promise<void> | undefined;
  try {
    await vi.waitFor(() => {
      expect(ruleWorkspace).toHaveBeenCalledTimes(4);
    });
    const waiting = Array.from({ length: 21 }, (_, i) => put(i + 4));
    // One overflow response proves that the other 20 requests filled the queue.
    expect((await Promise.race(waiting)).statusCode).toBe(503);
    closing = app.close();
    const refused = vi.fn();
    void Promise.all(waiting).then(refused);
    await vi.waitFor(() => {
      expect(refused).toHaveBeenCalledOnce();
    });
    for (const response of await Promise.all(waiting)) {
      expect(response.statusCode).toBe(503);
      expect(response.headers["retry-after"]).toBe("1");
    }
  } finally {
    finishEdits();
    await (closing ?? app.close());
    await db.destroy();
  }
  expect(
    (await Promise.all(active)).map((response) => response.statusCode),
  ).toEqual([204, 204, 204, 204]);
  expect(ruleWorkspace).toHaveBeenCalledTimes(4);
});
