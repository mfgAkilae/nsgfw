import {
  hasRequiredSchema,
  requireAuditRuntime,
  startAuditDelivery,
  verifyAuditIfDue,
  migrate,
  migrateJobQueue,
  runRuleExpiry,
  submitPreparedExpiries,
  publishApprovedExpiries,
  startInstanceWorker,
  sharedReadBudget,
  openDatabase,
} from "@nsgfw/db";
import type { FastifyInstance } from "fastify";
import { readConfig, readToolPathsConfig, StartupError } from "./config.js";

async function main(): Promise<void> {
  const config = readConfig(process.argv.slice(2), process.env);
  const db = openDatabase(
    config.databaseUrl,
    config.role === "migrate" ? "migrate" : "runtime",
  );
  if (config.role === "migrate") {
    try {
      await migrateJobQueue(config.databaseUrl);
      await migrate(db);
    } finally {
      await db.destroy();
    }
    return;
  }

  const servers: FastifyInstance[] = [];
  let stopWorker: (() => Promise<void>) | undefined;
  let stopAudit: (() => Promise<void>) | undefined;
  let stopping = false;
  async function close() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 10_000).unref();
    try {
      const results = await Promise.allSettled([
        ...servers.map((server) => server.close()),
        stopWorker?.(),
        stopAudit?.(),
      ]);
      await db.destroy();
      if (results.some((result) => result.status === "rejected"))
        process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
    }
  }

  try {
    if (!(await hasRequiredSchema(db))) {
      throw new StartupError(
        "Database schema is older than required. Run the migrate role first.",
      );
    }
    const { buildAppServer, buildHealthServer } = await import("./http.js");
    const { readToolIdentity, readEntraConfig } =
      await import("./entra-config.js");
    const identity = readToolIdentity(process.env);
    const {
      armCredential,
      azureRead,
      deploymentArm,
      azureEnvironmentAccess,
      readNetworkInventory,
    } = await import("@nsgfw/azure");
    const credential = identity && armCredential(identity);
    const budget = sharedReadBudget(db);
    const read = credential && azureRead(credential, budget);
    const policies =
      read &&
      (await import("./policy-precheck.js")).policyPrecheck(
        read,
        deploymentArm(credential, budget),
      );
    const policyGate =
      policies && (await import("./policy-precheck.js")).policyGate(policies);
    const azure =
      identity && read && azureEnvironmentAccess(identity.tenantId, read);
    const health = buildHealthServer(() => hasRequiredSchema(db));
    servers.push(health);
    const entra = config.role !== "worker" && readEntraConfig(process.env);
    // An unconfigured API serves only sign-in setup and health; it cannot write.
    if (entra || config.role !== "api") {
      try {
        await requireAuditRuntime(db, config.role !== "api", Boolean(entra));
      } catch {
        throw new StartupError(
          "Audit writers require a non-owner runtime role. Apply the audit grants after migration.",
        );
      }
      stopAudit = startAuditDelivery(db);
    }
    const { inventoryJobs, toolSubnets } =
      await import("./network-inventory.js");
    const ownSubnets = toolSubnets(process.env.NSGFW_TOOL_SUBNET_IDS);
    const paths = readToolPathsConfig(process.env.NSGFW_TOOL_PATHS);
    if (config.role !== "worker") {
      const sessions = entra && {
        db,
        origin: entra.origin,
        tenantId: entra.tenantId,
        accessContact: entra.accessContact,
        toolClientId: entra.clientId,
        toolSubnetIds: ownSubnets,
        ...(paths && { paths }),
        ...(azure && { azure }),
        ...(policies && {
          checkPlannedPolicies: policies,
          commitPrecheck: (
            await import("./deployment-precheck.js")
          ).commitPrecheck(
            db,
            entra.tenantId,
            deploymentArm(credential, budget),
            policyGate,
          ),
        }),
        verifyBearer: (await import("./bearer.js")).entraBearerVerifier(
          entra.tenantId,
          entra.clientId,
        ),
        identityProvider: (await import("./identity.js")).entraIdentityProvider(
          entra,
        ),
      };
      const app = await buildAppServer(undefined, sessions || undefined);
      servers.push(app);
      await app.listen({ port: config.appPort, host: "0.0.0.0" });
    }
    if (config.role !== "api") {
      const { refreshDuePermissions, refreshEnvironmentServiceTags } =
        await import("./environment-service.js");
      const { armDeploymentJobs } = await import("./arm-deployment.js");
      stopWorker = await startInstanceWorker(config.databaseUrl, {
        auditVerification: () => verifyAuditIfDue(db),
        expiry: () =>
          runRuleExpiry(db, {
            ...(identity && {
              tenantId: identity.tenantId,
              toolClientId: identity.clientId,
            }),
            ...(process.env.NSGFW_TOOL_SUBNET_IDS !== undefined && {
              toolSubnetIds: ownSubnets,
            }),
            ...(process.env.PUBLIC_ORIGIN && {
              publicOrigin: process.env.PUBLIC_ORIGIN,
            }),
            ...(process.env.ACCESS_CONTACT && {
              accessContact: process.env.ACCESS_CONTACT,
            }),
            ...(paths && { paths }),
          }),
        ...(identity &&
          credential &&
          policies &&
          azure && {
            approvedExpiries: async () => {
              await submitPreparedExpiries(
                db,
                identity.tenantId,
                policies,
                paths,
              );
              await publishApprovedExpiries(
                db,
                {
                  tenantId: identity.tenantId,
                  toolClientId: identity.clientId,
                  toolSubnetIds: ownSubnets,
                  ...(paths && { paths }),
                  ...(process.env.PUBLIC_ORIGIN && {
                    publicOrigin: process.env.PUBLIC_ORIGIN,
                  }),
                  ...(process.env.ACCESS_CONTACT && {
                    accessContact: process.env.ACCESS_CONTACT,
                  }),
                },
                (await import("./deployment-precheck.js")).commitPrecheck(
                  db,
                  identity.tenantId,
                  deploymentArm(credential, budget),
                  policyGate,
                ),
              );
            },
            deployments: armDeploymentJobs(
              db,
              identity.tenantId,
              azure,
              deploymentArm(credential, budget),
              policyGate,
            ),
          }),
        inventory: inventoryJobs(
          db,
          identity && azure
            ? {
                tenantId: identity.tenantId,
                azure,
                read: (subs) => readNetworkInventory(read, subs, ownSubnets),
              }
            : undefined,
        ),
        permissions: () =>
          refreshDuePermissions(
            identity && azure
              ? { db, tenantId: identity.tenantId, azure }
              : { db },
          ),
        ...(identity &&
          azure && {
            serviceTags: () =>
              refreshEnvironmentServiceTags(db, identity.tenantId, azure),
          }),
      });
    }
    await health.listen({ port: config.healthPort, host: "0.0.0.0" });
  } catch (error) {
    await close();
    throw error;
  }
  function shutdown() {
    void close().catch(() => {
      console.error("Runtime shutdown failed.");
      process.exitCode = 1;
    });
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  console.error(
    error instanceof StartupError
      ? error.message
      : "Runtime failed. Check the database connection, permissions and listener configuration.",
  );
  process.exitCode = 1;
});
