import {
  TerraformMembershipChanged,
  terraformMembership,
} from "./terraform-membership.js";
import { armMatches, type deploymentArm } from "@nsgfw/azure";
import { sql } from "kysely";
import { renderDataContracts, type RootTarget } from "@nsgfw/contract";
import { engineVersion, type ManagedNsg, type WriteState } from "@nsgfw/engine";
import type { PullRequest, RepositoryWriter } from "@nsgfw/git";
import {
  armWriteWaits,
  deployedBaseline,
  terraformPlanClosesOnly,
  type openDatabase,
} from "@nsgfw/db";
import {
  terraformRoot,
  type ArmTarget,
  type ArmBaseline,
  type TerraformSettings,
} from "@nsgfw/model/environments";

type ArmReader = Pick<ReturnType<typeof deploymentArm>, "get">;
type Db = ReturnType<typeof openDatabase>;
type Value = WriteState["nsgs"][number] | WriteState["subnets"][number];
interface PlannedWrite {
  id: string;
  position: number;
  terraform_step: number | null;
  resource_id: string;
  target: ArmTarget | null;
  engine_value: Value | null;
  dependencies: {
    peerEnvironment?: string;
    seconds?: number;
    version?: number;
  }[];
  ready: boolean;
}
interface Stage {
  version: number;
  position: number;
  write_ids: string[];
  files: Record<string, string>;
  pull: PullRequest | null;
  status: "publishing" | "open" | "merged";
}

async function stageFiles(
  db: Db,
  env: string,
  settings: TerraformSettings,
  stage: Pick<Stage, "version" | "position">,
  writes: PlannedWrite[],
) {
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const resources = new Map<string, { value: Value; arm: ArmTarget }>();
  const deployed = await db
    .selectFrom("deployed_state")
    .selectAll()
    .where("environment_id", "=", env)
    .execute();
  for (const { resource_id, arm_state, value } of deployed) {
    const arm =
      arm_state ??
      ("subnetId" in value
        ? { kind: "subnet" as const, nsgId: value.nsgId }
        : null);
    if (arm) resources.set(resource_id.toLowerCase(), { value, arm });
  }
  for (const { resource_id, target, engine_value } of writes) {
    const id = resource_id.toLowerCase();
    if (target && engine_value)
      resources.set(id, { value: engine_value, arm: target });
    else resources.delete(id);
  }
  type Root = {
    root: string;
    nsgs: RootTarget["nsgs"][number][];
    subnetAssociations: RootTarget["subnetAssociations"][number][];
    asgs: [];
    asgMemberships: [];
  };
  const roots = new Map<string, Root>();
  const touched = new Set(
    writes.map((write) =>
      terraformRoot(
        settings.pathPattern,
        write.resource_id.split("/")[2]?.toLowerCase() ?? "",
      ),
    ),
  );
  for (const root of touched)
    roots.set(root, {
      root,
      nsgs: [],
      subnetAssociations: [],
      asgs: [],
      asgMemberships: [],
    });
  const base = new Map(
    deployed.map((row) => [row.resource_id.toLowerCase(), row]),
  );
  for (const [id, { value, arm }] of resources) {
    const root = roots.get(
      terraformRoot(settings.pathPattern, id.split("/")[2] ?? ""),
    );
    if (!root) continue;
    if (arm.kind === "nsg" && "managedNsgId" in value) {
      if (!value.zoneId || !arm.location)
        throw new Error("Incomplete Terraform NSG target");
      root.nsgs.push({
        policy: { ...value, zoneId: value.zoneId } as ManagedNsg,
        contentVersion: Number(arm.tags["nsgfw-version"]),
        location: arm.location,
        flushConnection: arm.flushConnection,
        importExisting: base.get(id)?.arm_state === null,
      });
    }
    if (
      arm.kind === "subnet" &&
      "subnetId" in value &&
      arm.nsgId &&
      resources.get(arm.nsgId.toLowerCase())?.arm.kind === "nsg"
    )
      root.subnetAssociations.push({
        subnetId: value.subnetId,
        managedNsgId: arm.nsgId,
      });
  }
  return renderDataContracts({
    instanceId: instance.id,
    engineVersion,
    revision: "v" + String(stage.version) + "-step" + String(stage.position),
    roots: [...roots.values()],
  });
}

class TerraformDrift extends Error {}

async function stageBaselines(
  db: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  stage: Stage,
) {
  const touched = new Set(
    Object.keys(stage.files).map((path) =>
      path === "nsgfw.contract.json"
        ? "."
        : path.slice(0, -"/nsgfw.contract.json".length),
    ),
  );
  const deployed = await db
    .selectFrom("deployed_state")
    .selectAll()
    .where("environment_id", "=", env)
    .execute();
  const { rows } = await sql<{
    resource_id: string;
  }>`select resource_id from arm_resource_write
    where environment_id=${env} and version=${stage.version} and id=any(${stage.write_ids}::text[])`.execute(
    db,
  );
  const pending = rows.map((row) => row.resource_id);
  const baselines = new Map<string, ArmBaseline | null>();
  for (const row of deployed) {
    const id = row.resource_id.toLowerCase();
    if (
      touched.has(terraformRoot(settings.pathPattern, id.split("/")[2] ?? ""))
    )
      baselines.set(
        row.resource_id,
        deployedBaseline(row.arm_state, row.value),
      );
  }
  const tracked = new Set([...baselines.keys()].map((id) => id.toLowerCase()));
  for (const id of pending)
    if (!tracked.has(id.toLowerCase())) baselines.set(id, null);
  const membership = await terraformMembership(db, tenant, env);
  const authorized = new Set(
    membership.subscriptions.filter(
      (sub) =>
        membership.completed.has(sub) ||
        (stage.pull && membership.legacyReceipt),
    ),
  );
  const roots = new Set(
    [...authorized].map((sub) => terraformRoot(settings.pathPattern, sub)),
  );
  for (const id of baselines.keys()) {
    if (!authorized.has(id.split("/")[2]?.toLowerCase() ?? ""))
      throw new TerraformMembershipChanged(
        "Terraform Subscription is no longer verified and bootstrapped: " + id,
      );
  }
  if ([...touched].some((root) => !roots.has(root)))
    throw new TerraformMembershipChanged(
      "Terraform root is outside verified and bootstrapped Membership.",
    );
  return baselines;
}

async function precheck(
  db: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  stage: Stage,
  armReader: ArmReader,
) {
  const baselines = await stageBaselines(db, tenant, env, settings, stage);
  for (const [id, baseline] of baselines) {
    const live = await armReader.get(id).catch(() => {
      throw new TerraformDrift(
        "Terraform Drift pre-check could not read " + id,
      );
    });
    const state = (
      live?.properties as { provisioningState?: unknown } | undefined
    )?.provisioningState;
    if (typeof state === "string" && state.toLowerCase() !== "succeeded")
      throw new TerraformDrift(
        "Terraform Drift pre-check found incomplete provisioning for " + id,
      );
    if (!armMatches(live, baseline)) throw new TerraformDrift("Drift: " + id);
  }
}

export async function terraformStep(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryWriter,
  armReader: ArmReader,
) {
  const job = (
    await sql<{
      version: number;
      status: string;
      planVersion: number | null;
      automatic: boolean;
      inWindow: boolean;
    }>`
    select d.version,d.status,case when d.write_order_recorded then d.plan_version end as "planVersion",
      coalesce(c.actor_id like 'tool:%',s.owner_id like 'tool:%') as automatic,
      exists(
        select from terraform_stage prior join version_commit pv on pv.number=prior.version
        join change_set ps on ps.id=pv.set_id
        where prior.environment_id=d.environment_id and prior.version<d.version and prior.opened_at is not null
        and coalesce(pv.actor_id like 'tool:%',ps.owner_id like 'tool:%')
        group by prior.version having min(prior.opened_at)>clock_timestamp()-interval '30 minutes'
      ) as "inWindow"
      from arm_deployment d join version_commit c on c.number=d.version join change_set s on s.id=c.set_id
      where d.environment_id=${env} order by d.version desc limit 1
  `.execute(trx)
  ).rows[0];
  if (!job) return;
  let active = (
    await sql<Stage>`
    select version,position,write_ids,files,pull,status from terraform_stage
    where environment_id=${env} and status in ('publishing','open','merged')
  `.execute(trx)
  ).rows[0];
  if (active?.status === "merged") return; // #111 owns observation and confirmation.
  const batchExempt =
    job.automatic &&
    !(active?.version === job.version && active.pull) &&
    (await terraformPlanClosesOnly(
      trx,
      tenant,
      env,
      job.version,
      job.planVersion,
    ));
  const batched = job.automatic && job.inWindow && !batchExempt;
  if (!active) {
    if (job.status !== "running" || batched) return;
    const { rows } = await sql<PlannedWrite & { status: string }>`
      select id,position,terraform_step,resource_id,target,engine_value,dependencies,status,due_at<=statement_timestamp() as ready
      from arm_resource_write where environment_id=${env} and version=${job.version} order by position,id
    `.execute(trx);
    const pending = rows.filter((write) => write.status === "pending");
    if (!pending.length) {
      if (rows.every((write) => write.status === "confirmed"))
        await sql`update arm_deployment set status='deployed' where environment_id=${env} and version=${job.version}`.execute(
          trx,
        );
      return;
    }
    const phase = Math.min(
      ...pending.map((write) => write.terraform_step ?? 0),
    );
    const current = pending.filter(
      (write) => (write.terraform_step ?? 0) === phase,
    );
    const isolated = (write: PlannedWrite) =>
      write.dependencies.some(
        (dep) =>
          dep.peerEnvironment ||
          (dep.version !== undefined && dep.version !== job.version),
      );
    const groups = [
      current.filter((write) => !isolated(write)),
      ...current.filter(isolated).map((write) => [write]),
    ].filter((group) => group.length);
    const waits = await armWriteWaits(
      trx,
      tenant,
      env,
      job.version,
      current.map((write) => write.id),
    );
    const selected = groups.find((group) => {
      const ids = new Set(group.map((write) => write.id));
      return group.every(
        (write) =>
          write.ready &&
          !waits.some(
            (wait) =>
              wait.writeId === write.id &&
              !(
                wait.wait === "succeeded" &&
                wait.dependencyVersion === job.version &&
                wait.dependencyId &&
                ids.has(wait.dependencyId)
              ),
          ),
      );
    });
    if (!selected) return;
    const {
      rows: [next],
    } = await sql<{ position: number }>`
      select coalesce(max(position), -1)+1 as position from terraform_stage
      where environment_id=${env} and version=${job.version}
    `.execute(trx);
    const position = next?.position ?? 0;
    active = {
      version: job.version,
      position,
      write_ids: selected.map((write) => write.id),
      files: await stageFiles(
        trx,
        env,
        settings,
        { version: job.version, position },
        selected,
      ),
      pull: null,
      status: "publishing",
    };
    await sql`insert into terraform_stage(environment_id,version,position,write_ids,files)
      values (${env},${active.version},${active.position},${active.write_ids}::text[],${JSON.stringify(active.files)}::jsonb)`.execute(
      trx,
    );
    // Reserve these writes before making a provider request. The peer
    // planner considers both possible outcomes until Azure observation ends.
    await sql`update arm_resource_write set status='inflight'
      where environment_id=${env} and version=${active.version} and id=any(${active.write_ids}::text[])`.execute(
      trx,
    );
    return;
  }

  const superseded = active.version < job.version && !batched;
  let pull = active.pull;
  const branch =
    "nsgfw/" +
    env +
    "/v" +
    String(active.version) +
    "/step-" +
    String(active.position);
  if (!pull) {
    const stage = active;
    try {
      pull = await git.publish(settings, {
        branch,
        recoverOnly: superseded,
        beforeCreate: () =>
          precheck(trx, tenant, env, settings, stage, armReader),
        title:
          "nsgfw Version " +
          String(active.version) +
          " step " +
          String(active.position + 1),
        files: new Map(
          Object.entries(active.files).sort(([a], [b]) => a.localeCompare(b)),
        ),
      });
    } catch (error) {
      if (
        !(error instanceof TerraformDrift) &&
        !(error instanceof TerraformMembershipChanged)
      )
        throw error;
      await sql`update terraform_stage set status='closed' where environment_id=${env}
        and version=${active.version} and position=${active.position}`.execute(
        trx,
      );
      await sql`update arm_resource_write set status='failed',error=${error.message}
        where environment_id=${env} and version=${active.version} and id=any(${active.write_ids}::text[])`.execute(
        trx,
      );
      await sql`update arm_deployment set status='failed',error=${error.message}
        where environment_id=${env} and version=${active.version}`.execute(trx);
      return;
    }
  }
  if (!pull) {
    if (!superseded) throw new Error("Terraform step has no pull request");
    await sql`update terraform_stage set status='closed' where environment_id=${env}
      and version=${active.version} and position=${active.position}`.execute(
      trx,
    );
    await sql`update arm_resource_write set status='superseded' where environment_id=${env}
      and version=${active.version} and id=any(${active.write_ids}::text[])`.execute(
      trx,
    );
    return;
  }
  const expectedHead = pull.headSha;
  let observed = await git.pullRequest(settings, pull.number);
  let rejection: string | undefined;
  if (observed.state === "open") {
    const stage = active;
    try {
      if (!superseded) {
        await stageBaselines(trx, tenant, env, settings, stage);
        if (
          active.pull &&
          settings.autoMerge &&
          observed.headSha === expectedHead
        )
          await git.mergeWhenAllowed(
            settings,
            observed.number,
            expectedHead,
            () => precheck(trx, tenant, env, settings, stage, armReader),
          );
      }
    } catch (error) {
      if (
        !(error instanceof TerraformDrift) &&
        !(error instanceof TerraformMembershipChanged)
      )
        throw error;
      rejection = error.message;
    }
    if (superseded || rejection) {
      await git.close(settings, observed.number);
      observed = await git.pullRequest(settings, observed.number);
    }
  }
  // opened_at records a charged admission. Keep pure closing PRs out of
  // the window without adding metadata to the observation watcher's receipt.
  const chargeWindow =
    !active.pull && !(active.version === job.version && batchExempt);
  await sql`update terraform_stage set pull=${JSON.stringify({ ...observed, headSha: expectedHead })}::jsonb,
    opened_at=case when ${chargeWindow} then coalesce(opened_at,clock_timestamp()) else opened_at end, status=${observed.state}, merged_at=case when ${observed.state}='merged' then clock_timestamp() end
    where environment_id=${env} and version=${active.version} and position=${active.position}`.execute(
    trx,
  );
  if (observed.state !== "closed") return;
  const obsolete = active.version < job.version;
  const failure = rejection ?? "Terraform pull request was closed.";
  await sql`update arm_resource_write set status=${obsolete ? "superseded" : "failed"}, error=${obsolete ? null : failure}
    where environment_id=${env} and version=${active.version} and id=any(${active.write_ids}::text[])`.execute(
    trx,
  );
  if (!obsolete)
    await sql`update arm_deployment set status='failed',error=${failure}
      where environment_id=${env} and version=${active.version}`.execute(trx);
}
