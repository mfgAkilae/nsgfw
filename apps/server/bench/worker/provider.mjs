import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { openDatabase } from "@nsgfw/db";
import { armSecurityRules } from "@nsgfw/engine";
import { database, profile, resourceIds } from "./config.mjs";

// Reuse the repository ETag/PUT/readback fixture inside the provider container.
const require = createRequire(import.meta.resolve("@nsgfw/azure"));
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier === "@azure/core-rest-pipeline" &&
        context.parentURL?.endsWith("/deployment-fixture.ts")
        ? require.resolve(specifier)
        : specifier,
      context,
    );
  },
});
const { deploymentFixture } = await import("/app/deployment-fixture.ts");
hook.deregister();
const { createHttpHeaders } = require("@azure/core-rest-pipeline");
const arm = deploymentFixture("/unused");
arm.resources.clear();
arm.control.visible = true;
arm.control.synchronous = true;

const db = openDatabase(database, "migrate");
let cursor = "";
for (;;) {
  const page = await db
    .selectFrom("deployed_state")
    .select(["resource_id", "kind", "value"])
    .where("resource_id", ">", cursor)
    .orderBy("resource_id")
    .limit(500)
    .execute();
  if (!page.length) break;
  for (const { resource_id: id, kind, value } of page) {
    arm.resources.set(id, {
      id,
      location: "eastus",
      etag: '"seed"',
      properties: {
        provisioningState: "Succeeded",
        ...(kind === "nsg"
          ? { securityRules: armSecurityRules(value), flushConnection: false }
          : { networkSecurityGroup: { id: value.nsgId } }),
      },
    });
    cursor = id;
  }
}
await db.destroy();

const calls = { quotas: 0, policies: 0, permissions: 0, unsupported: 0 };
const readsAfterWrite = new Map();
const written = new Set();
const readsSinceLastWrite = new Set();
createServer(async (req, res) => {
  try {
    const path = new URL(req.url, "http://arm").pathname;
    const send = (body) => res.end(JSON.stringify(body));
    if (path === "/bench/evidence")
      return send({
        calls,
        writes: arm.writes,
        distinctReadsSinceLastWrite: readsSinceLastWrite.size,
        readsAfterWrite: Object.fromEntries(readsAfterWrite),
        resources: Object.fromEntries(
          arm.writes.map((id) => [id, arm.resources.get(id)]),
        ),
      });
    if (path.endsWith("/permissions") && req.method === "GET") {
      calls.permissions++;
      return send({ value: [{ actions: ["*"], notActions: [] }] });
    }
    if (path.endsWith("/checkPolicyRestrictions") && req.method === "POST") {
      calls.policies++;
      for await (const _chunk of req) {
        /* Drain the request. */
      }
      return send({ fieldRestrictions: [] });
    }
    if (path.endsWith("/networkWatchers") && req.method === "GET")
      return send({ value: [] });
    if (path.endsWith("/virtualNetworks") && req.method === "GET")
      return send({ value: [{ id: resourceIds.vnet, location: "eastus" }] });
    if (path.endsWith("/serviceTags") && req.method === "GET")
      return send({
        values: [
          {
            name: "Storage.EastUS",
            properties: { addressPrefixes: ["198.51.100.0/24"] },
          },
        ],
      });
    if (path.endsWith("/usages") && req.method === "GET") {
      calls.quotas++;
      return send({
        value: [
          {
            name: { value: "NetworkSecurityGroups" },
            currentValue: profile.zones,
            limit: Math.max(5000, profile.zones + 1000),
          },
        ],
      });
    }
    if (req.method === "GET" && !arm.resources.has(path)) {
      calls.unsupported++;
      console.error("Unsupported fixture GET", path);
      return res.writeHead(404).end("{}");
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const result = await arm.transport.sendRequest({
      url: "https://management.azure.com" + req.url,
      method: req.method,
      headers: createHttpHeaders(req.headers),
      body: body || undefined,
    });
    if (req.method === "PUT" && result.status === 200) {
      written.add(path);
      readsSinceLastWrite.clear();
    }
    if (req.method === "GET" && result.status === 200 && written.size) {
      readsSinceLastWrite.add(path);
      if (written.has(path))
        readsAfterWrite.set(path, (readsAfterWrite.get(path) ?? 0) + 1);
    }
    res.writeHead(result.status, result.headers.toJSON());
    res.end(result.bodyAsText);
  } catch (error) {
    console.error(error.message);
    res.writeHead(500).end("{}");
  }
}).listen(8080, "0.0.0.0");
