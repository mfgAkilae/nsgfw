import { anyAddress, anyService } from "@nsgfw/model";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { app, edit, origin, session, zone } from "./publication-fixture.js";

it("refuses a NUL character in Rule text as a bad request, not a server error", async () => {
  const owner = await session(randomUUID());
  const create = async (text: { name: string; comment: string }) => {
    const { token } = (
      await app.inject({ url: "/api/rule-base", cookies: owner })
    ).json<{ token: string }>();
    const id = randomUUID();
    return app.inject({
      url: "/api/rules/" + id,
      method: "PUT",
      cookies: owner,
      headers: { origin },
      payload: {
        verb: "create",
        token,
        rule: {
          id,
          action: "deny",
          source: [zone.id],
          destination: [anyAddress.id],
          service: [anyService.id],
          owner: { kind: "group", id: "net" },
          enabled: true,
          ticketReference: "",
          ...text,
        },
      },
    });
  };
  // PostgreSQL text and jsonb cannot store U+0000.
  expect((await create({ name: "a\u0000b", comment: "" })).statusCode).toBe(
    400,
  );
  expect((await create({ name: "ok", comment: "x\u0000" })).statusCode).toBe(
    400,
  );
  await edit(owner, randomUUID(), "after", "create", {}, false);
});
