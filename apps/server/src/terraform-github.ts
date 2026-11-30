import type { deploymentArm } from "@nsgfw/azure";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { renderDataContracts } from "@nsgfw/contract";
import { githubApp, type RepositoryWriter } from "@nsgfw/git";
import {
  environmentCatalog,
  recoveryStatus,
  prepareDeployment,
  publicationLock,
  RecoveryWriteHeld,
  withDeploymentLease,
  withRecoveryWrite,
  type openDatabase,
} from "@nsgfw/db";
import { terraformStep } from "./terraform-stages.js";
import { terraformRoot } from "@nsgfw/model/environments";

interface VaultCredential {
  getToken(scope: string): Promise<{ token: string } | null>;
}

export function keyVaultSecrets(
  credential: VaultCredential,
  http: typeof fetch = fetch,
) {
  return async (reference: string) => {
    const url = new URL(reference);
    if (
      url.protocol !== "https:" ||
      !/^[a-z0-9-]+\.vault\.azure\.net$/.test(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/secrets\/[a-z0-9-]+(?:\/[a-f0-9]{32})?$/i.test(url.pathname)
    )
      throw new Error("Invalid GitHub App Key Vault secret reference");
    url.searchParams.set("api-version", "7.4");
    const access = await credential.getToken(
      "https://vault.azure.net/.default",
    );
    if (!access) throw new Error("Key Vault credential unavailable");
    const response = await http(url, {
      headers: { authorization: "Bearer " + access.token },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("Could not read the GitHub App secret");
    const secret = (await response.json()) as { value?: string };
    if (!secret.value) throw new Error("GitHub App secret is empty");
    return secret.value;
  };
}

export function configuredGitHub(credential: VaultCredential | undefined) {
  const appId = process.env.NSGFW_GITHUB_APP_ID;
  const privateKeySecret = process.env.NSGFW_GITHUB_APP_KEY_SECRET;
  if (!appId && !privateKeySecret) return;
  if (!credential || !appId || !privateKeySecret)
    throw new Error(
      "GitHub App configuration requires an App ID, Key Vault secret reference and Tool identity",
    );
  return githubApp({
    appId,
    privateKeySecret,
    readSecret: keyVaultSecrets(credential),
  });
}

type Db = ReturnType<typeof openDatabase>;

export function terraformGithubJobs(
  db: Db,
  tenant: string,
  git: RepositoryWriter,
  arm: Pick<ReturnType<typeof deploymentArm>, "get">,
) {
  return {
    async due() {
      if ((await recoveryStatus(db)).mode !== "normal") return [];
      const { rows } = await sql<{ id: string; tenant_id: string }>`
        select id,tenant_id from environment where tenant_id=${tenant}
        and deployment_mode='Terraform' and inventory='verified' and (
          (not terraform_bootstrapped and terraform_bootstrap_pr->>'state' is distinct from 'closed')
          or (terraform_bootstrapped and (
            exists(select from terraform_stage s where s.environment_id=environment.id and s.status in ('publishing','open','merged'))
            or exists(select from arm_deployment_retry r where r.environment_id=environment.id)
            or exists(select from arm_deployment d where d.environment_id=environment.id and d.status in ('queued','running','waiting')
              and not exists(select from arm_deployment next where next.environment_id=d.environment_id and next.version>d.version))
          ))
        )
        order by id
      `.execute(db);
      return rows;
    },
    async deploy(requestTenant: string, id: string) {
      if (requestTenant !== tenant) return;
      await withDeploymentLease(
        db,
        tenant,
        id,
        async (conn, guard) => {
          const [entry] = await environmentCatalog(conn, tenant, id);
          const settings = entry?.environment.terraform;
          if (
            !entry ||
            !settings ||
            entry.environment.check.inventory !== "verified"
          )
            return;
          const current = await conn
            .selectFrom("environment")
            .select(["terraform_bootstrapped", "terraform_bootstrap_pr"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          if (current.terraform_bootstrapped) {
            const {
              rows: [active],
            } = await sql<{ active: boolean }>`
            select exists(select from terraform_stage where environment_id=${id}
              and status in ('publishing','open','merged')) as active
          `.execute(conn);
            if (
              !active?.active &&
              (await recoveryStatus(conn)).mode === "normal"
            ) {
              const {
                rows: [plan],
              } = await sql<{ needed: boolean }>`
              select exists(select from (select status from arm_deployment where environment_id=${id} order by version desc limit 1) latest
                where status in ('queued','waiting'))
                or exists(select from arm_deployment_retry where environment_id=${id}) as needed
            `.execute(conn);
              if (plan?.needed)
                await prepareDeployment(
                  conn,
                  tenant,
                  id,
                  guard,
                  new Date(0).toISOString(),
                );
            }
            try {
              await withRecoveryWrite(
                conn,
                "automatic",
                async (_resource, trx) => {
                  await publicationLock.execute(trx);
                  await guard(trx);
                  await terraformStep(trx, tenant, id, settings, git, arm);
                },
                id,
              );
            } catch (error) {
              if (!(error instanceof RecoveryWriteHeld)) throw error;
            }
            return;
          }
          if (current.terraform_bootstrap_pr?.state === "closed") return;
          try {
            await withRecoveryWrite(
              conn,
              "automatic",
              async (_resource, trx) => {
                await guard(trx);
                let pull = current.terraform_bootstrap_pr;
                if (!pull) {
                  const hcl = await readFile(
                    new URL(
                      "../hcl/nsgfw.tf",
                      import.meta.resolve("@nsgfw/contract"),
                    ),
                    "utf8",
                  );
                  const files = new Map<string, string>();
                  const roots = new Set<string>();
                  for (const subscription of entry.environment
                    .subscriptionIds) {
                    const root = terraformRoot(
                      settings.pathPattern,
                      subscription,
                    );
                    roots.add(root);
                    files.set(
                      root === "." ? "nsgfw.tf" : root + "/nsgfw.tf",
                      hcl,
                    );
                  }
                  if (!files.size) return;
                  const instance = await trx
                    .selectFrom("nsgfw_instance")
                    .select("id")
                    .executeTakeFirstOrThrow();
                  for (const [path, bytes] of Object.entries(
                    renderDataContracts({
                      instanceId: instance.id,
                      engineVersion: "bootstrap",
                      revision: "bootstrap",
                      roots: [...roots].map((root) => ({
                        root,
                        nsgs: [],
                        subnetAssociations: [],
                        asgs: [],
                        asgMemberships: [],
                      })),
                    }),
                  ))
                    files.set(path, bytes);
                  pull = await git.publish(settings, {
                    branch: [
                      "nsgfw",
                      id,
                      "bootstrap",
                      createHash("sha256")
                        .update(
                          JSON.stringify([
                            settings.owner,
                            settings.name,
                            settings.baseBranch,
                            settings.pathPattern,
                          ]),
                        )
                        .digest("hex")
                        .slice(0, 16),
                    ].join("/"),
                    title: "Bootstrap nsgfw Terraform",
                    files,
                    addOnly: true,
                  });
                }
                let observedBootstrapHead: string | undefined;
                if (pull) {
                  const observed = await git.pullRequest(settings, pull.number);
                  if (
                    current.terraform_bootstrap_pr &&
                    observed.state === "open" &&
                    settings.autoMerge
                  )
                    await git.mergeWhenAllowed(
                      settings,
                      observed.number,
                      pull.headSha,
                    );
                  observedBootstrapHead = observed.headSha;
                  pull = { ...observed, headSha: pull.headSha };
                }
                await trx
                  .updateTable("environment")
                  .set({
                    terraform_bootstrapped:
                      !pull ||
                      (pull.state === "merged" &&
                        pull.headSha === observedBootstrapHead),
                    terraform_bootstrap_pr: pull ? JSON.stringify(pull) : null,
                  })
                  .where("id", "=", id)
                  .execute();
              },
              id,
            );
          } catch (error) {
            if (!(error instanceof RecoveryWriteHeld)) throw error;
          }
        },
        undefined,
        "Terraform",
      );
    },
  };
}
