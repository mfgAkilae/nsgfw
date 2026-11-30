// After the timed wave, authenticate as each measured author in the isolated fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { openDatabase, replaceSession } from "@nsgfw/db";
import { buildAppServer } from "../http.js";
import { tenantId, rule } from "./estate.mjs";

const db = openDatabase(process.env.DATABASE_URL);
const origin = "https://bench.invalid";
const app = await buildAppServer(process.env.BENCH_WEB_ROOT, {
  db,
  origin,
  tenantId,
  identityProvider: {},
  accessContact: "",
});
try {
  const ids = readFileSync(process.argv[2], "utf8")
    .split("\n")
    .filter((x) => x.startsWith("{"))
    .map((x) => JSON.parse(x))
    .filter((x) => x.wallReady)
    .map((x) => x.setId);
  assert.equal(new Set(ids).size, 20);
  const sets = await db
    .selectFrom("change_set")
    .select(["id", "owner_id", "base_version", "revision"])
    .where("id", "in", ids)
    .execute();
  assert.equal(sets.length, 20);
  for (const set of sets) {
    assert.equal(set.revision, 1);
    const token = randomBytes(32).toString("base64url");
    await replaceSession(
      db,
      undefined,
      {
        tenant_id: tenantId,
        object_id: set.owner_id,
        display_name: "Stale token check",
        instance_admin: false,
        session_hash: createHash("sha256").update(token).digest("base64url"),
      },
      [],
    );
    // This was the no-current-set token returned before the author's first edit.
    const old = JSON.stringify([[tenantId, set.owner_id], set.base_version]);
    const cookies = { "__Host-nsgfw-session": token };
    const current = () =>
      app.inject({ url: "/api/change-sets/current/preview", cookies });
    const before = await current();
    assert.equal(before.statusCode, 200);
    const { setId, revision, token: currentToken, summary } = before.json();
    assert.equal(setId, set.id);
    assert.equal(revision, 1);
    assert.equal(summary.status, "ready");
    assert.notEqual(old, currentToken);
    const res = await app.inject({
      method: "PUT",
      url: "/api/rules/stale",
      headers: { origin },
      cookies,
      payload: {
        verb: "create",
        token: old,
        rule: rule("stale", ["z0"], ["a9999"]),
      },
    });
    assert.equal(res.statusCode, 409);
    assert.deepStrictEqual((await current()).json(), before.json());
    console.log(JSON.stringify({ setId, revision, status: 409 }));
  }
} finally {
  await app.close();
  await db.destroy();
}
