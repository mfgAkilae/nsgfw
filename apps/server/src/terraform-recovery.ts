import { sql } from "kysely";
import type { PullRequest, RepositoryWriter } from "@nsgfw/git";
import { auditTransaction, type openDatabase } from "@nsgfw/db";
import type { TerraformSettings } from "@nsgfw/model/environments";
import type { Stage } from "./terraform-stages.js";

type Db = ReturnType<typeof openDatabase>;

export const recoveryMergeFailure =
  "Terraform pull request merged during Recovery mode.";

/**
 * Recovery mode withdraws auto-merge or auto-complete from every open stage
 * and Overwrite pull request. A refused withdrawal stays pending, and the
 * Recovery view and Health show the pull request as still armed.
 */
export async function withdrawAutoMerge(
  db: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryWriter,
) {
  // A pull request that no run after an earlier mode saw open keeps that
  // mode's start: a merge since then is still one from Recovery mode.
  await sql`insert into terraform_recovery_pull(environment_id,version,position,recovery_since,number)
    select s.environment_id,s.version,s.position,r.since,(s.pull->>'number')::int
    from terraform_stage s cross join instance_recovery r
    where s.environment_id=${env} and s.status='open' and s.pull is not null and r.since is not null
    on conflict(environment_id,version,position) do nothing`.execute(db);
  const { rows } = await sql<Pick<Stage, "version" | "position">>`
    select p.version,p.position from terraform_recovery_pull p cross join instance_recovery r
    where p.environment_id=${env} and r.since is not null
    and (p.withdrawn_at is null or p.withdrawn_at<r.since) order by p.version,p.position
  `.execute(db);
  for (const { version, position } of rows)
    await auditTransaction(db, async (trx, record) => {
      const key = sql`environment_id=${env} and version=${version} and position=${position}`;
      const {
        rows: [pending],
      } = await sql<{ number: number; url: string }>`
        select p.number,s.pull->>'url' as url from terraform_recovery_pull p
        join terraform_stage s using(environment_id,version,position)
        cross join instance_recovery r
        where p.environment_id=${env} and p.version=${version} and p.position=${position} and r.since is not null
        and (p.withdrawn_at is null or p.withdrawn_at<r.since) and s.status='open' for update of p skip locked
      `.execute(trx);
      if (!pending) return;
      let result: string;
      try {
        const pull = await git.pullRequest(settings, pending.number);
        if (pull.state === "open") {
          if (!git.cancelAutoMerge)
            throw new Error("The Git provider cannot withdraw auto-merge.");
          await git.cancelAutoMerge(settings, pending.number);
          result = "withdrawn";
        } else result = pull.state;
      } catch (error) {
        await sql`update terraform_recovery_pull set attempted_at=clock_timestamp(),
          error=${error instanceof Error ? error.message : "The withdrawal failed."} where ${key}`.execute(
          trx,
        );
        return;
      }
      await sql`update terraform_recovery_pull set withdrawn_at=clock_timestamp(),attempted_at=clock_timestamp(),error=null
        where ${key}`.execute(trx);
      record({
        tenantId: tenant,
        actorId: "nsgfw",
        actor: "nsgfw",
        kind: "deployments",
        action: "withdrawAutoMerge",
        subject: pending.url,
        reason: "Recovery mode",
        result,
        scopes: ["environment:" + env],
      });
    });
}

/** The Environments with a pull request that is still armed in Recovery mode. */
export function withdrawalsDue(
  db: Db,
  tenant: string,
  providers: readonly string[] | undefined,
) {
  return sql<{ id: string; tenant_id: string }>`
    select e.id,e.tenant_id from environment e cross join instance_recovery r
    where e.tenant_id=${tenant} and e.deployment_mode='Terraform' and r.since is not null
    and (${providers ?? null}::text[] is null
      or coalesce(e.terraform_settings->>'provider','GitHub')=any(${providers ?? null}::text[]))
    and exists(select from terraform_stage s left join terraform_recovery_pull p
      on p.environment_id=s.environment_id and p.version=s.version and p.position=s.position
      where s.environment_id=e.id and s.status='open' and s.pull is not null
      and (p.withdrawn_at is null or p.withdrawn_at<r.since))
    order by e.id
  `.execute(db);
}

// mergedAt is the provider's clock and the mode start the database's. A
// merge shortly before the mode counts as one from the mode: the step fails
// and its apply shows as Drift.
const clockSkew = sql`interval '5 minutes'`;

/**
 * A pull request that was open in Recovery mode and merged after the mode
 * started is not the stage's result. Until a Deployment run after the mode
 * takes it over, its merge counts as one from the mode. A step that passed
 * the Recovery gate before the mode started sees the mode itself.
 */
export async function mergedInRecovery(
  trx: Db,
  env: string,
  stage: Pick<Stage, "version" | "position">,
  pull: PullRequest,
) {
  if (pull.state !== "merged") return false;
  const mergedAt = sql`${pull.mergedAt ?? null}::timestamptz`;
  const {
    rows: [row],
  } = await sql<{
    merged: boolean;
  }>`select exists(select from terraform_recovery_pull
      where environment_id=${env} and version=${stage.version} and position=${stage.position}
      and (${mergedAt} is null or recovery_since-${clockSkew}<=${mergedAt}))
    or exists(select from instance_recovery where since is not null and since-${clockSkew}<=${mergedAt}) as merged`.execute(
    trx,
  );
  return row?.merged ?? false;
}

/** A Deployment run after the mode decides again about an open pull request. */
export async function releaseRecoveryPull(
  trx: Db,
  env: string,
  stage: Pick<Stage, "version" | "position">,
) {
  await sql`delete from terraform_recovery_pull
    where environment_id=${env} and version=${stage.version} and position=${stage.position}`.execute(
    trx,
  );
}
