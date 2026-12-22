import { waivedPolicyKeys } from "@nsgfw/db";
import {
  checkRecovery,
  toolWriterObjectId,
  recoveryCheckDue,
  type RecoveryProbe,
  hasRequiredSchema,
  requireAuditRuntime,
  startAuditDelivery,
  verifyAuditIfDue,
  migrate,
  migrateJobQueue,
  runRuleExpiry,
  submitPreparedExpiries,
  publishApprovedExpiries,
  publishScheduledCommits,
  startInstanceWorker,
  deliverDueAlerts,
  sharedReadBudget,
  openDatabase,
} from "@nsgfw/db";
import type { FastifyInstance } from "fastify";
import { readConfig, readToolPathsConfig, StartupError } from "./config.js";

export async function main(fixtureProbe?: RecoveryProbe): Promise<void> {
  // Node runs as PID 1 in the image, where Linux ignores SIGTERM without a
  // handler. Until the runtime is up, a stop ends the process; PostgreSQL
  // rolls back an open migration.
  const early = () => process.exit(143);
  process.once("SIGTERM", early);
  process.once("SIGINT", early);
  const config = readConfig(process.argv.slice(2), process.env);
  const db =
    config.role === "migrate"
      ? openDatabase(config.databaseUrl, "migrate")
      : openDatabase(config.databaseUrl, "runtime", config.database);
  if (config.role === "migrate") {
    try {
      await migrateJobQueue(config.databaseUrl);
      // The operator needs the cause: the installers stop at a failed migration.
      await migrate(db).catch((error: unknown) => {
        throw new StartupError(
          error instanceof Error ? error.message : "Database migration failed.",
          { cause: error },
        );
      });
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
      recoveryObservation,
      armCredential,
      azureRead,
      trafficAnalytics,
      trafficRuleHits,
      deploymentArm,
      azureEnvironmentAccess,
      armMemberEvidence,
      readNetworkInventory,
      readRecoveryResources,
      writerEvidence,
    } = await import("@nsgfw/azure");
    const credential = identity && armCredential(identity);
    const { configuredGit, terraformGithubJobs } =
      await import("./terraform-github.js");
    const git = configuredGit(credential || undefined);
    const { environmentWriterEvidence } =
      await import("./terraform-writer-evidence.js");
    const budget = sharedReadBudget(db);
    const read = credential && azureRead(credential, budget);
    const policies =
      read &&
      (await import("./policy-precheck.js")).policyPrecheck(
        read,
        deploymentArm(credential, budget),
      );
    const policyGate =
      policies &&
      (await import("./policy-precheck.js")).policyGate(
        policies,
        (context, findings) => waivedPolicyKeys(db, context, findings),
      );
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
    }
    const marker = process.env.NSGFW_RESTORE_MARKER;
    const probe = fixtureProbe
      ? { ...fixtureProbe, marker: marker ?? fixtureProbe.marker }
      : identity && credential && read
        ? {
            tenantId: identity.tenantId,
            clientId: identity.clientId,
            marker,
            observe: recoveryObservation(credential, read, identity.tenantId),
          }
        : {
            tenantId: "",
            clientId: "",
            marker,
            observe: () =>
              Promise.reject(
                new StartupError(
                  "The Recovery check requires a Tool identity.",
                ),
              ),
          };
    if (entra || config.role !== "api") {
      await checkRecovery(db, probe);
      stopAudit = startAuditDelivery(db);
    }
    const { inventoryJobs, toolSubnets } =
      await import("./network-inventory.js");
    const ownSubnets = toolSubnets(process.env.NSGFW_TOOL_SUBNET_IDS);
    const paths = readToolPathsConfig(process.env.NSGFW_TOOL_PATHS);
    if (config.role !== "worker") {
      const writerObjectId =
        entra && read ? await toolWriterObjectId(db) : undefined;
      const sessions = entra && {
        db,
        origin: entra.origin,
        tenantId: entra.tenantId,
        accessContact: entra.accessContact,
        ...("certificatePath" in entra.credential && {
          certificatePath: entra.credential.certificatePath,
        }),
        toolClientId: entra.clientId,
        ...(git && { git }),
        toolSubnetIds: ownSubnets,
        ...(read && {
          recoveryResources: (subscriptions: string[]) =>
            readRecoveryResources(read, subscriptions),
        }),
        ...(paths && { paths }),
        ...(config.previewWorkers !== undefined && {
          previewWorkers: config.previewWorkers,
        }),
        ...(config.ruleWriteLimit !== undefined && {
          ruleWriteLimit: config.ruleWriteLimit,
        }),
        ...(azure && { azure }),
        ...(credential && {
          recoveryArm: deploymentArm(credential, budget),
          ...(read && {
            readWriterEvidence: environmentWriterEvidence(
              db,
              identity.tenantId,
              git,
              writerEvidence(read, deploymentArm(credential, budget), [
                identity.clientId,
                ...(writerObjectId ? [writerObjectId] : []),
              ]),
            ),
          }),
        }),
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
        ...(identity &&
          credential &&
          read && {
            flows: trafficAnalytics(credential, read),
            flowIdentity: identity.clientId,
          }),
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
      const { refreshRuleHits } = await import("@nsgfw/db");
      const hits = credential && read && trafficRuleHits(credential, read);
      const { driftJobs } = await import("./drift-worker.js");
      const arm = credential && deploymentArm(credential, budget);
      const alerts =
        identity &&
        credential &&
        (await import("./alerts.js")).alertTransport(process.env, {
          graph: (await import("./identity.js")).graphAppToken(identity),
          vault: async () =>
            (
              await credential.getToken("https://vault.azure.net/.default", {
                abortSignal: AbortSignal.timeout(10000),
              })
            ).token,
        });
      const gitJobs =
        identity &&
        git &&
        arm &&
        terraformGithubJobs(db, identity.tenantId, git, arm);
      const armJobs =
        identity &&
        azure &&
        arm &&
        policies &&
        armDeploymentJobs(db, identity.tenantId, azure, arm, policyGate);
      stopWorker = await startInstanceWorker(config.databaseUrl, {
        ...(identity &&
          alerts && {
            alerts: () => deliverDueAlerts(db, identity.tenantId, alerts),
          }),
        ...(identity &&
          hits && {
            ruleHits: () =>
              refreshRuleHits(db, identity.tenantId, identity.clientId, hits),
          }),
        recoveryCheck: async () => {
          if (await recoveryCheckDue(db)) await checkRecovery(db, probe);
        },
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
          arm &&
          policies &&
          azure && {
            drift: driftJobs(
              db,
              identity.tenantId,
              azure,
              read,
              arm,
              ownSubnets,
              git,
            ),
            scheduledCommits: async () => {
              const objectId = await toolWriterObjectId(db);
              await publishScheduledCommits(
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
                  arm,
                  policyGate,
                ),
                environmentWriterEvidence(
                  db,
                  identity.tenantId,
                  git,
                  writerEvidence(read, arm, [
                    identity.clientId,
                    ...(objectId ? [objectId] : []),
                  ]),
                ),
              );
            },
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
                  arm,
                  policyGate,
                ),
              );
            },
          }),
        ...((gitJobs || armJobs) && {
          deployments: {
            async due() {
              return [
                ...((await armJobs?.due()) || []),
                ...((await gitJobs?.due()) || []),
              ];
            },
            async deploy(tenant, environment) {
              await armJobs?.deploy(tenant, environment);
              await gitJobs?.deploy(tenant, environment);
            },
          },
        }),
        inventory: inventoryJobs(
          db,
          identity && azure
            ? {
                tenantId: identity.tenantId,
                azure,
                read: (subs) => readNetworkInventory(read, subs, ownSubnets),
                memberEvidence: (ids) => armMemberEvidence(read, ids),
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
  process.off("SIGTERM", early);
  process.off("SIGINT", early);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(
      error instanceof StartupError
        ? error.message
        : "Runtime failed. Check the database connection, permissions and listener configuration.",
    );
    process.exitCode = 1;
  });
