import { sql } from "kysely";
import { renderDataContracts } from "@nsgfw/contract";
import type { RepositoryReader } from "@nsgfw/git";
import {
  environmentCatalog,
  saveTerraformContractCheck,
  terraformContractEdits,
  terraformContractHash,
  terraformContractPath,
  type openDatabase,
  type TerraformContractObservation,
} from "@nsgfw/db";
import {
  terraformRoot,
  type TerraformSettings,
} from "@nsgfw/model/environments";

type Db = ReturnType<typeof openDatabase>;

interface Reference {
  root: string;
  path: string;
  bytes: string;
  revision: string | null;
  writtenAt: Date | null;
  /** Bytes of a stage whose merge the worker has not observed yet. */
  pending: string[];
}

function revisionOf(bytes: string) {
  try {
    const revision = (JSON.parse(bytes) as { revision?: unknown }).revision;
    return typeof revision === "string" ? revision : null;
  } catch {
    return null;
  }
}

/** What nsgfw wrote last into each Data contract file of the Environment. */
async function contractReferences(
  db: Db,
  env: string,
  settings: TerraformSettings,
  subscriptions: readonly string[],
) {
  const stages = (
    await sql<{
      status: string;
      files: Record<string, string>;
      merged_at: Date | null;
    }>`select status,files,merged_at from terraform_stage where environment_id=${env}
      and status in ('publishing','open','merged','observed','applyTimeout')
      order by merged_at desc nulls last,version desc,position desc`.execute(db)
  ).rows;
  const {
    rows: [bootstrap],
  } = await sql<{
    completed: string[] | null;
    instance: string;
  }>`select e.terraform_bootstrap_state->'completed' completed,i.id instance
      from environment e,nsgfw_instance i where e.id=${env}`.execute(db);
  const completed = new Set(
    (bootstrap?.completed ?? []).map((sub) => sub.toLowerCase()),
  );
  const roots = new Map<string, boolean>();
  for (const subscription of subscriptions.map((s) => s.toLowerCase())) {
    const root = terraformRoot(settings.pathPattern, subscription);
    roots.set(root, (roots.get(root) ?? false) || completed.has(subscription));
  }
  const references: Reference[] = [];
  for (const [root, bootstrapped] of [...roots].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const path = terraformContractPath(root);
    const merged = stages.find(
      (stage) =>
        ["merged", "observed", "applyTimeout"].includes(stage.status) &&
        stage.files[path] !== undefined,
    );
    const pending = stages
      .filter((stage) => ["publishing", "open"].includes(stage.status))
      .flatMap((stage) => stage.files[path] ?? []);
    if (merged?.files[path] !== undefined) {
      const bytes = merged.files[path];
      references.push({
        root,
        path,
        bytes,
        revision: revisionOf(bytes),
        writtenAt: merged.merged_at,
        pending,
      });
    } else if (bootstrapped && bootstrap) {
      const bytes = renderDataContracts({
        instanceId: bootstrap.instance,
        engineVersion: "bootstrap",
        revision: "bootstrap",
        roots: [
          {
            root,
            nsgs: [],
            subnetAssociations: [],
            asgs: [],
            asgMemberships: [],
          },
        ],
      })[path];
      if (bytes !== undefined)
        references.push({
          root,
          path,
          bytes,
          revision: "bootstrap",
          writtenAt: null,
          pending,
        });
    }
  }
  return references;
}

/**
 * The hand edits that the base branch holds now in the given Data contract
 * files that a Drift poll compared before, found like the poll finds them.
 * Undefined while the last comparison of the Environment was unavailable.
 */
export async function liveContractEdits(
  db: Db,
  tenant: string,
  env: string,
  git: RepositoryReader,
  paths: readonly string[],
) {
  const {
    rows: [check],
  } = await sql<{
    unavailable: boolean;
  }>`select unavailable from terraform_contract_check where environment_id=${env}`.execute(
    db,
  );
  if (check?.unavailable) return undefined;
  const compared = new Set(
    (
      await sql<{
        path: string;
      }>`select path from terraform_contract_file where environment_id=${env}
        and path=any(${paths}::text[])`.execute(db)
    ).rows.map((row) => row.path),
  );
  if (!compared.size) return [];
  const [entry] = await environmentCatalog(db, tenant, env);
  const settings = entry?.environment.terraform;
  if (!entry || !settings) return undefined;
  const references = (
    await contractReferences(
      db,
      env,
      settings,
      entry.environment.subscriptionIds,
    )
  ).filter((reference) => compared.has(reference.path));
  const revision = await git.baseRevision?.(settings);
  const edits = [];
  for (const reference of references) {
    const bytes = await git.readFile(settings, reference.path, revision);
    if (
      bytes === reference.bytes ||
      (bytes !== null && reference.pending.includes(bytes))
    )
      continue;
    const commit = await (
      git.lastCommit?.(settings, reference.path, revision) ??
      Promise.resolve(null)
    ).catch(() => null);
    edits.push({
      path: reference.path,
      root: reference.root,
      commit: commit?.sha ?? null,
      observed: bytes === null ? null : terraformContractHash(bytes),
    });
  }
  return edits;
}

async function compareContracts(
  db: Db,
  tenant: string,
  env: string,
  git: RepositoryReader,
) {
  const {
    rows: [due],
  } = await sql<{ due: boolean }>`select (c.checked_at is null
      or c.checked_at<=clock_timestamp()-make_interval(mins=>e.drift_poll_minutes))
      and (c.attempted_at is null or c.attempted_at<=clock_timestamp()-interval '1 minute') as due
    from environment e left join terraform_contract_check c on c.environment_id=e.id
    where e.id=${env} and e.tenant_id=${tenant} and e.deployment_mode='Terraform'`.execute(
    db,
  );
  if (!due?.due) return;
  const [entry] = await environmentCatalog(db, tenant, env);
  const settings = entry?.environment.terraform;
  if (!entry || !settings) return;
  if (entry.environment.check.inventory !== "verified") {
    await saveTerraformContractCheck(db, tenant, env, entry.revision, null);
    return;
  }
  const references = await contractReferences(
    db,
    env,
    settings,
    entry.environment.subscriptionIds,
  );
  let observations: TerraformContractObservation[] | null = [];
  try {
    // One base commit for every file, so a moving branch cannot mix states.
    const revision = await git.baseRevision?.(settings);
    for (const reference of references) {
      const bytes = await git.readFile(settings, reference.path, revision);
      const written = terraformContractHash(reference.bytes);
      const restored =
        bytes === reference.bytes ||
        (bytes !== null && reference.pending.includes(bytes));
      const commit = restored
        ? null
        : await (
            git.lastCommit?.(settings, reference.path, revision) ??
            Promise.resolve(null)
          ).catch(() => null);
      observations.push({
        root: reference.root,
        path: reference.path,
        written,
        revision: reference.revision,
        writtenAt: reference.writtenAt,
        observed:
          bytes === null
            ? null
            : restored
              ? written
              : terraformContractHash(bytes),
        edit: restored
          ? null
          : {
              commit: commit?.sha ?? null,
              author: commit?.author ?? null,
              committedAt: commit?.committedAt ?? null,
              resources: terraformContractEdits(reference.bytes, bytes),
            },
      });
    }
  } catch {
    // A partial read cannot clear an earlier finding or prove a new one.
    observations = null;
  }
  await saveTerraformContractCheck(
    db,
    tenant,
    env,
    entry.revision,
    observations,
  );
}

/**
 * The Drift poll of a Terraform Environment compares the Data contract files
 * on the base branch with the bytes nsgfw wrote last.
 */
export async function checkTerraformContracts(
  db: Db,
  tenant: string,
  env: string,
  git: RepositoryReader,
) {
  await db.connection().execute(async (conn) => {
    const claimed = await sql<{
      held: boolean;
    }>`select pg_try_advisory_lock(77,hashtext(id::text)) held
      from environment where id=${env} and tenant_id=${tenant} and deployment_mode='Terraform'`.execute(
      conn,
    );
    if (!claimed.rows[0]?.held) return;
    try {
      await compareContracts(conn, tenant, env, git);
    } finally {
      await sql`select pg_advisory_unlock(77,hashtext(${env}::text))`.execute(
        conn,
      );
    }
  });
}
