import { azureRead, deploymentArm } from "@nsgfw/azure";
import { openDatabase, sharedReadBudget } from "@nsgfw/db";
import { buildAppServer } from "../../dist/http.js";
import { commitPrecheck } from "../../dist/deployment-precheck.js";
import { policyGate, policyPrecheck } from "../../dist/policy-precheck.js";
import { tenantId } from "../estate.mjs";
import { origin } from "./config.mjs";
import { credential, transport } from "./transport.mjs";

const db = openDatabase(process.env.DATABASE_URL);
const budget = sharedReadBudget(db);
const read = azureRead(credential, budget, transport);
const arm = deploymentArm(credential, budget, transport);
const policy = policyPrecheck(read, arm);
const app = await buildAppServer(undefined, {
  db,
  origin,
  tenantId,
  identityProvider: {},
  accessContact: "",
  paths: [
    {
      source: { address: "192.0.2.4" },
      destination: { address: "198.51.100.53" },
      protocol: "udp",
      port: 53,
    },
  ],
  checkPlannedPolicies: policy,
  commitPrecheck: commitPrecheck(db, tenantId, arm, policyGate(policy)),
});
await app.listen({ host: "0.0.0.0", port: 8080 });
process.once("SIGTERM", async () => {
  await app.close();
  await db.destroy();
});
