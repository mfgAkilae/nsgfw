import { sql } from "kysely";
import { renderDataContracts, type RootTarget } from "@nsgfw/contract";
import { engineVersion, type ManagedNsg, type WriteState } from "@nsgfw/engine";
import type { PullRequest, RepositoryWriter } from "@nsgfw/git";
import { armWriteWaits, type openDatabase } from "@nsgfw/db";
import {
  terraformRoot,
  type ArmTarget,
  type TerraformSettings,
} from "@nsgfw/model/environments";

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

export async function terraformStep(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryWriter,
) {
  const job = (
    await sql<{ version: number; status: string }>`
    select version,status from arm_deployment where environment_id=${env} order by version desc limit 1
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
  if (!active) {
    if (job.status !== "running") return;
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

  let pull = active.pull;
  const branch =
    "nsgfw/" +
    env +
    "/v" +
    String(active.version) +
    "/step-" +
    String(active.position);
  if (!pull)
    pull = await git.publish(settings, {
      branch,
      title:
        "nsgfw Version " +
        String(active.version) +
        " step " +
        String(active.position + 1),
      files: new Map(
        Object.entries(active.files).sort(([a], [b]) => a.localeCompare(b)),
      ),
    });
  if (!pull) throw new Error("Terraform step has no pull request");
  const expectedHead = pull.headSha;
  let observed = await git.pullRequest(settings, pull.number);
  if (observed.state === "open") {
    if (active.version < job.version) {
      await git.close(settings, observed.number);
      observed = await git.pullRequest(settings, observed.number);
    } else if (
      active.pull &&
      settings.autoMerge &&
      observed.headSha === expectedHead
    ) {
      await git.mergeWhenAllowed(settings, observed.number, expectedHead);
    }
  }
  await sql`update terraform_stage set pull=${JSON.stringify({ ...observed, headSha: expectedHead })}::jsonb,
    status=${observed.state}, merged_at=case when ${observed.state}='merged' then clock_timestamp() end
    where environment_id=${env} and version=${active.version} and position=${active.position}`.execute(
    trx,
  );
  if (observed.state !== "closed") return;
  const superseded = active.version < job.version;
  const failure = "Terraform pull request was closed.";
  await sql`update arm_resource_write set status=${superseded ? "superseded" : "failed"}, error=${superseded ? null : failure}
    where environment_id=${env} and version=${active.version} and id=any(${active.write_ids}::text[])`.execute(
    trx,
  );
  if (!superseded)
    await sql`update arm_deployment set status='failed',error=${failure}
      where environment_id=${env} and version=${active.version}`.execute(trx);
}
