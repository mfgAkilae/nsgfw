import type { deploymentArm } from "@nsgfw/azure";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { renderDataContracts } from "@nsgfw/contract";
import {
  azureDevOps,
  ForeignBranch,
  githubApp,
  gitProviders,
  repositoryProvider,
  type RepositoryWriter,
} from "@nsgfw/git";
import {
  drainRecoveryWrites,
  environmentCatalog,
  memberStepsRequired,
  peerTargetMoved,
  recoveryStatus,
  prepareDeployment,
  publicationLock,
  RecoveryWriteHeld,
  terraformContractHash,
  terraformContractPath,
  withDeploymentLease,
  withRecoveryWrite,
  type openDatabase,
  type TerraformBootstrapState,
  type TerraformBootstrapReceipt,
} from "@nsgfw/db";
import { confirmLateStages, terraformStep } from "./terraform-stages.js";
import { withdrawAutoMerge, withdrawalsDue } from "./terraform-recovery.js";
import {
  TerraformMembershipChanged,
  terraformMembership,
} from "./terraform-membership.js";
import {
  terraformRepository,
  terraformRoot,
  type TerraformSettings,
} from "@nsgfw/model/environments";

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

/** GitHub through the configured App, Azure DevOps through the Tool identity. */
export function configuredGit(credential: VaultCredential | undefined) {
  const github = configuredGitHub(credential);
  if (!github && !credential) return;
  return gitProviders({
    ...(github && { GitHub: github }),
    ...(credential && { AzureDevOps: azureDevOps({ credential }) }),
  });
}

type Db = ReturnType<typeof openDatabase>;

// The latest Deployment of the Environment (d) has writes a worker without
// Terraform member steps held. The planner plans it again (ADR 0024).
const heldPlan = sql`not d.member_steps_planned and not exists(select from arm_deployment next
    where next.environment_id=d.environment_id and next.version>d.version)
  and ((d.status='failed' and d.error=${memberStepsRequired}) or (d.status in ('running','waiting')
    and exists(select from arm_resource_write w where (w.environment_id,w.version)=(d.environment_id,d.version)
      and w.status='failed' and w.error=${memberStepsRequired})))`;

/** The Terraform Environment `id` plans before its next step: no stage is
 * open, and its latest Deployment is queued or waiting, has a Retry, holds
 * writes for member steps, or runs or waits for a network interface that
 * another Environment confirmed with another target (issue 245). */
export async function terraformPlanNeeded(conn: Db, id: string) {
  const {
    rows: [plan],
  } = await sql<{ needed: boolean }>`
    select not exists(select from terraform_stage where environment_id=${id}
        and status in ('publishing','open','merged'))
      and (exists(select from (select status from arm_deployment where environment_id=${id} order by version desc limit 1) latest
        where status in ('queued','waiting'))
      or exists(select from arm_deployment_retry where environment_id=${id})
      or exists(select from arm_deployment d where d.environment_id=${id} and ${heldPlan})
      or exists(select from (select * from arm_deployment where environment_id=${id} order by version desc limit 1) d
        where d.status in ('running','waiting') and ${peerTargetMoved})) as needed
  `.execute(conn);
  return plan?.needed ?? false;
}

export function terraformGithubJobs(
  db: Db,
  tenant: string,
  git: RepositoryWriter,
  arm: Pick<ReturnType<typeof deploymentArm>, "get">,
) {
  return {
    async due() {
      const recovery = await recoveryStatus(db);
      if (recovery.since)
        return (await withdrawalsDue(db, tenant, git.providers)).rows;
      if (recovery.mode !== "normal") return [];
      const { rows } = await sql<{ id: string; tenant_id: string }>`
        select id,tenant_id from environment where tenant_id=${tenant}
        and deployment_mode='Terraform'
        and (${git.providers ?? null}::text[] is null
          or coalesce(terraform_settings->>'provider','GitHub')=any(${git.providers ?? null}::text[]))
        and (
          (terraform_bootstrap_pr->>'state'='open' and not coalesce(terraform_bootstrap_state ? 'intent',false))
          or exists(select from terraform_stage s where s.environment_id=environment.id
            and s.status='merged' and s.merged_at + coalesce((environment.terraform_settings->>'applyTimeoutMinutes')::int,120)
              * interval '1 minute' <= statement_timestamp())
          or (inventory='verified' and (
          terraform_bootstrap_state ? 'intent'
          or terraform_bootstrap_pr->>'state'='open'
          or exists(select from environment_member m where m.environment_id=environment.id and m.resource like '/subscriptions/%'
            and not coalesce((terraform_bootstrap_state->'completed') ? split_part(m.resource,'/',3),false))
          or (
            exists(select from terraform_stage s where s.environment_id=environment.id and s.status in ('publishing','open','merged'))
            or exists(select from arm_deployment_retry r where r.environment_id=environment.id)
            or exists(select from terraform_overwrite o where o.environment_id=environment.id and not o.consumed)
            or exists(select from arm_deployment d where d.environment_id=environment.id and d.status in ('queued','running','waiting')
              and not exists(select from arm_deployment next where next.environment_id=d.environment_id and next.version>d.version))
            or exists(select from arm_deployment d where d.environment_id=environment.id and ${heldPlan})
          )
        )))
        order by id
      `.execute(db);
      return rows;
    },
    async deploy(requestTenant: string, id: string) {
      if (requestTenant !== tenant) return;
      if ((await recoveryStatus(db)).since) {
        const [entry] = await environmentCatalog(db, tenant, id);
        const settings = entry?.environment.terraform;
        if (
          settings &&
          (!git.providers ||
            git.providers.includes(repositoryProvider(settings)))
        ) {
          // A step that passed the Recovery gate before the mode started can
          // still request auto-merge until its transaction ends.
          await drainRecoveryWrites(db);
          await withdrawAutoMerge(db, tenant, id, settings, git);
        }
        return;
      }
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
            (git.providers &&
              !git.providers.includes(repositoryProvider(settings)))
          )
            return;
          const guarded = async <T>(run: (trx: Db) => Promise<T>) => {
            try {
              return await withRecoveryWrite(
                conn,
                "automatic",
                async (_resource, trx) => {
                  await publicationLock.execute(trx);
                  await guard(trx);
                  return run(trx);
                },
                id,
              );
            } catch (error) {
              if (!(error instanceof RecoveryWriteHeld)) throw error;
            }
          };
          const runStep = (deadlineOnly = false) =>
            guarded((trx) =>
              terraformStep(trx, tenant, id, settings, git, arm, deadlineOnly),
            );
          const current = await conn
            .selectFrom("environment")
            .select(["terraform_bootstrap_state", "terraform_bootstrap_pr"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          if (
            current.terraform_bootstrap_pr?.state === "open" &&
            !current.terraform_bootstrap_state?.intent
          ) {
            if (await runStep(true)) return;
            await retireLegacyBootstrap(
              conn,
              id,
              settings,
              current.terraform_bootstrap_pr,
              git,
              guard,
            );
            return;
          }
          if (entry.environment.check.inventory !== "verified") {
            await runStep(true);
            return;
          }
          const {
            rows: [active],
          } = await sql<{ active: boolean }>`
            select exists(select from terraform_stage where environment_id=${id}
              and status in ('publishing','open','merged')) as active
          `.execute(conn);
          const missing = entry.environment.subscriptionIds.filter(
            (subscription) =>
              !current.terraform_bootstrap_state?.completed.includes(
                subscription,
              ),
          );
          if (
            active?.active ||
            (!missing.length &&
              !current.terraform_bootstrap_state?.intent &&
              current.terraform_bootstrap_pr?.state !== "open")
          ) {
            if (
              !active?.active &&
              (await recoveryStatus(conn)).mode === "normal" &&
              (await terraformPlanNeeded(conn, id))
            ) {
              // The plan and the step's files both start from the Deployed
              // state, so a late apply has to be in it first.
              await guarded((trx) =>
                confirmLateStages(trx, tenant, id, settings, arm),
              );
              await prepareDeployment(
                conn,
                tenant,
                id,
                guard,
                new Date(0).toISOString(),
              );
            }
            await runStep();
            return;
          }
          try {
            await bootstrap(conn, tenant, id, settings, current, git, guard);
          } catch (error) {
            if (
              !(error instanceof RecoveryWriteHeld) &&
              !(error instanceof TerraformMembershipChanged)
            )
              throw error;
          }
        },
        undefined,
        "Terraform",
      );
    },
  };
}

// A 040/040b receipt has no durable root set. Even a healthy current
// Membership cannot establish the scope of the earlier PR or its auto-merge.
async function retireLegacyBootstrap(
  conn: Db,
  id: string,
  settings: TerraformSettings,
  receipt: TerraformBootstrapReceipt,
  git: RepositoryWriter,
  guard: (trx: Db) => Promise<void>,
) {
  try {
    await withRecoveryWrite(
      conn,
      "automatic",
      async (_resource, trx) => {
        await guard(trx);
        await git.cancelAutoMerge?.(settings, receipt.number).catch(() => {});
        await git.close(settings, receipt.number);
        const terminal = await git.pullRequest(settings, receipt.number);
        if (terminal.state === "open") return;
        await trx
          .updateTable("environment")
          .set({
            terraform_bootstrap_pr: JSON.stringify({
              ...terminal,
              headSha: receipt.headSha,
            }),
            terraform_bootstrapped: false,
            terraform_bootstrap_state: JSON.stringify({ completed: [] }),
          })
          .where("id", "=", id)
          .execute();
      },
      id,
    );
  } catch (error) {
    if (!(error instanceof RecoveryWriteHeld)) throw error;
  }
}

const hclPath = (root: string) => (root === "." ? "" : root + "/") + "nsgfw.tf";

/** Whether a Data contract surely holds no NSG, association, ASG or
 * membership. One that does not parse can still hold them. */
function emptyContract(bytes: string) {
  const holds = (value: unknown): boolean =>
    typeof value !== "object" ||
    value === null ||
    Object.values(value).some(holds);
  try {
    const data: unknown = JSON.parse(bytes);
    return (
      typeof data === "object" &&
      data !== null &&
      !Array.isArray(data) &&
      !Object.values(data).some(
        (value) => typeof value === "object" && value !== null && holds(value),
      )
    );
  } catch {
    return false;
  }
}

/** The nsgfw files that a merged bootstrap lacks, or its empty Data contract
 * with other bytes and still empty. The operator may replace the default HCL
 * and add files to the root. An empty Data contract must never replace one
 * that holds resources, because the apply would destroy them. So a contract
 * that was there before the bootstrap, or that got its resources on the
 * branch, stays, and the Drift poll reports it as a hand edit. */
async function missingBootstrapFiles(
  git: Pick<RepositoryWriter, "readFile">,
  intent: NonNullable<TerraformBootstrapState["intent"]>,
  // Empty when someone changed the branch before nsgfw stored its commit.
  bootstrapSha: string,
  mergeSha: string | undefined,
) {
  const missing: string[] = [];
  const roots = new Set(
    intent.subscriptions.map((sub) => terraformRoot(intent.pathPattern, sub)),
  );
  for (const root of roots) {
    const read = async (path: string, sha: string | undefined) =>
      sha ? git.readFile(intent.repository, path, sha) : null;
    if ((await read(hclPath(root), mergeSha)) === null)
      missing.push(hclPath(root));
    const contract = terraformContractPath(root);
    const written = intent.files[contract];
    if (written === undefined) continue;
    // The base branch can change between the intent and the commit.
    const committed = await read(contract, bootstrapSha);
    const expected =
      committed === null
        ? intent.contracts?.[contract]
        : terraformContractHash(committed);
    if (expected !== undefined && expected !== terraformContractHash(written))
      continue;
    const merged = await read(contract, mergeSha);
    if (merged === null || (merged !== written && emptyContract(merged)))
      missing.push(contract);
  }
  return missing.sort();
}

async function bootstrap(
  conn: Db,
  tenant: string,
  id: string,
  settings: TerraformSettings,
  current: {
    terraform_bootstrap_state: TerraformBootstrapState | null;
    terraform_bootstrap_pr: TerraformBootstrapReceipt | null;
  },
  git: RepositoryWriter,
  guard: (trx: Db) => Promise<void>,
) {
  let state = current.terraform_bootstrap_state ?? { completed: [] };
  let pull = current.terraform_bootstrap_pr;
  if (!state.intent && pull?.state !== "open") {
    state = await withRecoveryWrite(
      conn,
      "automatic",
      async (_resource, trx) => {
        await guard(trx);
        const membership = await terraformMembership(trx, tenant, id);
        const subscriptions = membership.subscriptions.filter(
          (sub) => !membership.completed.has(sub),
        );
        if (!subscriptions.length) return state;
        const hcl = await readFile(
          new URL("../hcl/nsgfw.tf", import.meta.resolve("@nsgfw/contract")),
          "utf8",
        );
        const roots = subscriptions.map((sub) =>
          terraformRoot(settings.pathPattern, sub),
        );
        const instance = await trx
          .selectFrom("nsgfw_instance")
          .select("id")
          .executeTakeFirstOrThrow();
        const rendered = Object.entries(
          renderDataContracts({
            instanceId: instance.id,
            engineVersion: "bootstrap",
            revision: "bootstrap",
            roots: roots.map((root) => ({
              root,
              nsgs: [],
              subnetAssociations: [],
              asgs: [],
              asgMemberships: [],
            })),
          }),
        );
        const files = new Map([
          ...roots.map((root) => [hclPath(root), hcl] as const),
          ...rendered,
        ]);
        const repository = terraformRepository(settings);
        // A bootstrap adds only files that the base branch lacks. After a
        // rejected one it also replaces the Data contracts that one left
        // changed, but only empty ones.
        const { rejected } = state;
        const contracts: Record<string, string> = {};
        const replaces: Record<string, string> = {};
        for (const [path, written] of rendered) {
          const prior = await git.readFile(repository, path);
          const replaced =
            prior !== null &&
            rejected?.files.includes(path) === true &&
            emptyContract(prior);
          if (replaced) replaces[path] = prior;
          contracts[path] = terraformContractHash(
            prior === null || replaced ? written : prior,
          );
        }
        const branch = [
          "nsgfw",
          id,
          "bootstrap",
          createHash("sha256")
            .update(
              JSON.stringify([
                repository,
                subscriptions,
                settings.pathPattern,
                // The rejected pull request still owns its branch name.
                ...(rejected ? [rejected.number] : []),
              ]),
            )
            .digest("hex")
            .slice(0, 16),
        ].join("/");
        const pending = {
          ...state,
          intent: {
            repository,
            subscriptions,
            pathPattern: settings.pathPattern,
            branch,
            files: Object.fromEntries(files),
            contracts,
            ...(Object.keys(replaces).length && { replaces }),
          },
        };
        await trx
          .updateTable("environment")
          .set({
            terraform_bootstrap_state: JSON.stringify(pending),
            terraform_bootstrap_pr: null,
            terraform_bootstrapped: false,
          })
          .where("id", "=", id)
          .execute();
        return pending;
      },
      id,
    );
    if (!state.intent) return;
    pull = null;
  }

  await withRecoveryWrite(
    conn,
    "automatic",
    async (_resource, trx) => {
      await guard(trx);
      const membership = await terraformMembership(trx, tenant, id);
      const intent = state.intent;
      const repository = intent?.repository ?? settings;
      const departed =
        intent?.subscriptions.some(
          (sub) => !membership.subscriptions.includes(sub),
        ) ?? false;
      const hadReceipt = Boolean(pull);
      let missing: string[] = [];
      if (!pull && intent)
        pull = await git
          .publish(repository, {
            branch: intent.branch,
            title: "Bootstrap nsgfw Terraform",
            files: new Map(Object.entries(intent.files)),
            addOnly: true,
            ...(intent.replaces && {
              replaces: new Map(Object.entries(intent.replaces)),
            }),
            recoverOnly: departed,
          })
          .catch((error: unknown) => {
            // Without a head of nsgfw nothing merges the pull request by itself,
            // and a merge has to hold the files of nsgfw.
            if (error instanceof ForeignBranch && error.pull)
              return { ...error.pull, headSha: "" };
            throw error;
          });
      if (pull) {
        let observed = await git.pullRequest(repository, pull.number);
        if (observed.state === "open" && departed) {
          await git.close(repository, observed.number);
          observed = await git.pullRequest(repository, observed.number);
        } else if (
          intent &&
          hadReceipt &&
          observed.state === "open" &&
          settings.autoMerge
        ) {
          await git.mergeWhenAllowed(repository, observed.number, pull.headSha);
        }
        // Someone else's commits are welcome in the bootstrap, for example the
        // backend, as long as the merge holds the files of nsgfw.
        if (
          intent &&
          !departed &&
          observed.state === "merged" &&
          observed.headSha !== pull.headSha
        )
          missing = await missingBootstrapFiles(
            git,
            intent,
            pull.headSha,
            observed.mergeSha,
          );
        pull = { ...observed, headSha: pull.headSha };
      }
      if (pull && intent && missing.length)
        // The next bootstrap covers only the roots that lack a file.
        state = {
          completed: [
            ...new Set([
              ...state.completed,
              ...intent.subscriptions.filter((sub) => {
                const root = terraformRoot(intent.pathPattern, sub);
                return ![hclPath(root), terraformContractPath(root)].some(
                  (path) => missing.includes(path),
                );
              }),
            ]),
          ].sort(),
          rejected: { number: pull.number, url: pull.url, files: missing },
        };
      else if (
        intent &&
        (!pull ||
          pull.state === "merged" ||
          (departed && pull.state === "closed"))
      ) {
        state = {
          completed: [
            ...new Set([
              ...state.completed,
              ...(!departed ? intent.subscriptions : []),
            ]),
          ].sort(),
        };
      }
      await trx
        .updateTable("environment")
        .set({
          terraform_bootstrap_state: JSON.stringify(state),
          terraform_bootstrapped:
            !state.intent &&
            membership.subscriptions.every((sub) =>
              state.completed.includes(sub),
            ),
          terraform_bootstrap_pr: pull ? JSON.stringify(pull) : null,
        })
        .where("id", "=", id)
        .execute();
    },
    id,
  );
}
