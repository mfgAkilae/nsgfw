// Run on stdin from the deployed server directory (see test-image.sh).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { openDatabase, requireAuditRuntime } from "@nsgfw/db";
import { entraBearerVerifier } from "./dist/bearer.js";
import { buildAppServer } from "./dist/http.js";

const editor = process.argv[2] === "editor";
const db = openDatabase(process.env.DATABASE_URL);
const tenantId = randomUUID(),
  clientId = randomUUID(),
  oid = randomUUID();
const issuer = "https://issuer.example.test/v2.0";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const token = await new SignJWT({
  tid: tenantId,
  oid,
  azp: clientId,
  ver: "2.0",
  idtyp: "app",
})
  .setProtectedHeader({ alg: "RS256" })
  .setIssuer(issuer)
  .setAudience(clientId)
  .setIssuedAt()
  .setNotBefore("0s")
  .setExpirationTime("2m")
  .sign(privateKey);
const server = await buildAppServer(undefined, {
  db,
  tenantId,
  origin: "https://console.example.test",
  accessContact: "",
  verifyBearer: entraBearerVerifier(
    tenantId,
    clientId,
    issuer,
    async () => publicKey,
  ),
  identityProvider: { directory: { groups: async () => [] } },
});
const headers = { authorization: "Bearer " + token };
try {
  await requireAuditRuntime(db);
  await db
    .insertInto("scope_assignment")
    .values({
      tenant_id: tenantId,
      scope: "instance",
      kind: "servicePrincipal",
      principal_id: oid,
      role: editor ? "editor" : "viewer",
      assigned_by: "fixture",
    })
    .execute();
  const collector = await server.inject({
    url: "/api/audit-log/export",
    headers,
  });
  assert.equal(collector.statusCode, 200);
  const workspace = await server.inject({ url: "/api/rule-base", headers });
  assert.equal(workspace.statusCode, 200);
  if (editor) {
    const firstEdit = () =>
      server.inject({
        method: "PUT",
        url: "/api/rules/r1",
        headers,
        payload: {
          token: workspace.json().token,
          verb: "create",
          rule: {
            id: "r1",
            name: "Fixture",
            enabled: true,
            source: ["builtin:any-address"],
            destination: ["builtin:any-address"],
            service: ["builtin:any-service"],
            action: "allow",
            comment: "",
            ticketReference: "",
            owner: { kind: "group", id: "test" },
          },
        },
      });
    const replies = await Promise.all([firstEdit(), firstEdit()]);
    assert.deepEqual(
      replies.map((reply) => reply.statusCode).sort(),
      [200, 409],
    );
    assert.equal(
      replies.find((reply) => reply.statusCode === 200).json().changeSet
        .revision,
      1,
    );
  }
} finally {
  await server.close();
  await db.destroy();
}
