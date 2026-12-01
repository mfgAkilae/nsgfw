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

it("admits the configured number of Rule PUTs and passes a minimal-response preference through", async () => {
  vi.mocked(ruleWorkspace).mockReset();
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
      ruleWriteLimit: 2,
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
  vi.mocked(ruleWorkspace).mockImplementation(async (...args) => {
    await activeEdits;
    return (
      args[6] === "minimal"
        ? { status: 200, minimal: true, body: { token: "next" } }
        : { status: 204 }
    ) as Awaited<ReturnType<typeof ruleWorkspace>>;
  });
  await app.ready();
  const put = (id: number, prefer?: string) =>
    app.inject({
      method: "PUT",
      url: "/api/rules/" + String(id),
      headers: { origin, ...(prefer && { prefer }) },
      payload: { token: "token", verb: "edit", rule: {} },
    });
  try {
    const responses = [
      put(1, "return=minimal"),
      put(2, 'handling=lenient; x=1, return="minimal"'),
      put(3),
      put(4, "return=representation"),
    ];
    await vi.waitFor(() => {
      expect(ruleWorkspace).toHaveBeenCalledTimes(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ruleWorkspace).toHaveBeenCalledTimes(2);
    finishEdits();
    const [minimal, quoted, full, representation] =
      await Promise.all(responses);
    expect(ruleWorkspace).toHaveBeenCalledTimes(4);
    for (const response of [minimal, quoted]) {
      expect(response?.statusCode).toBe(200);
      expect(response?.headers["preference-applied"]).toBe("return=minimal");
      expect(response?.json()).toEqual({ token: "next" });
    }
    for (const response of [full, representation]) {
      expect(response?.statusCode).toBe(204);
      expect(response?.headers["preference-applied"]).toBeUndefined();
    }
  } finally {
    finishEdits();
    await app.close();
    await db.destroy();
  }
});
