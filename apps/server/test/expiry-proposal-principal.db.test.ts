import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  claimExpiryProposal,
  claimInventoryProposal,
  runRuleExpiry,
} from "@nsgfw/db";
import {
  app,
  db,
  edit,
  options,
  origin,
  post,
  session,
  tenantId,
  type Cookies,
} from "./publication-fixture.js";

const call = (
  who: Cookies,
  url: string,
  payload?: object,
  method: "GET" | "POST" | "PUT" | "DELETE" = payload ? "POST" : "GET",
) =>
  app.inject({
    cookies: who,
    url,
    method,
    headers: { origin },
    ...(payload && { payload }),
  });
async function assign(
  admin: Cookies,
  kind: "user" | "group" | "servicePrincipal",
  principalId: string,
  role: string,
) {
  const response = await call(
    admin,
    "/api/access/assignments",
    { scope: "instance", kind, principalId, role },
    "PUT",
  );
  expect(response.statusCode, response.body).toBe(204);
}
async function describe(owner: Cookies, setId: string) {
  const { token } = (await call(owner, "/api/change-sets")).json<{
    token: string;
  }>();
  const details = await call(
    owner,
    "/api/change-sets/" + setId + "/details",
    { token, description: "Reviewed change", ticket: "" },
    "PUT",
  );
  expect(details.statusCode, details.body).toBe(204);
}
// The person stays in the group. Only the tool's last directory check ages,

// Tool proposals need a human editor: a service principal may not take over
// or dismiss them, as for Inventory Adopts and the other tool Change sets.
it("refuses a service principal the expired deny proposal as it refuses an Inventory Adopt", async () => {
  const owner = await session(randomUUID());
  const put = await call(
    owner,
    "/api/instance/approval",
    { level: "none" },
    "PUT",
  );
  expect(put.statusCode, put.body).toBe(204);
  const draft = await edit(owner, "vendor-deny", "Vendor deny", "create", {
    expiryDate: "2099-03-15",
  });
  await describe(owner, draft.setId);
  const { token } = (
    await call(owner, "/api/change-sets/current/preview")
  ).json<{ token: string }>();
  expect((await post(app, owner, { ...draft, token })).statusCode).toBe(201);
  await runRuleExpiry(
    db,
    { tenantId, paths: options.paths },
    new Date("2099-03-16"),
  );
  const proposal = (
    await sql<{
      set_id: string;
    }>`select set_id from rule_expiry_action where tenant_id=${tenantId} and rule_id='vendor-deny'`.execute(
      db,
    )
  ).rows[0];
  if (!proposal) throw new Error("Missing expired deny proposal");
  const script = randomUUID();
  await assign(owner, "servicePrincipal", script, "editor");
  await sql`insert into bearer_membership(tenant_id,object_id,groups,checked_at)
    values(${tenantId},${script}::uuid,'{}',clock_timestamp())`.execute(db);
  const actor = {
    id: script,
    tenantId,
    kind: "servicePrincipal" as const,
    instanceAdmin: false,
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    name: "Script",
  };
  expect(await claimInventoryProposal(db, tenantId, actor, randomUUID())).toBe(
    403,
  );
  expect(await claimExpiryProposal(db, tenantId, actor, proposal.set_id)).toBe(
    403,
  );
  const owners = await sql<{
    owner_id: string;
  }>`select owner_id from change_set where id=${proposal.set_id}`.execute(db);
  expect(owners.rows).toEqual([{ owner_id: "tool:rule-expiry" }]);
}, 30000);
