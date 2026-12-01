import {
  TerraformMembershipChanged,
  terraformMembership,
} from "./terraform-membership.js";
import { terraformOverwriteStep } from "./terraform-overwrite.js";
import { armDifferences, armMatches, type deploymentArm } from "@nsgfw/azure";
import { sql } from "kysely";
import { renderDataContracts, type RootTarget } from "@nsgfw/contract";
import { engineVersion, type ManagedNsg, type WriteState } from "@nsgfw/engine";
import {
  UnverifiableRevision,
  type PullRequest,
  type RepositoryReader,
  type RepositoryWriter,
} from "@nsgfw/git";
import {
  armWriteWaits,
  auditRestoredHandEdits,
  deployedBaseline,
  terraformAcceptedDrift,
  terraformDriftCheckpoints,
  terraformDriftHash,
  terraformPlanClosesOnly,
  terraformUnconfirmedEdits,
  type openDatabase,
} from "@nsgfw/db";
import { adoptedOnly } from "./deployment-precheck.js";
import { liveContractEdits } from "./terraform-drift.js";
import {
  terraformRoot,
  type ArmTarget,
  type ArmBaseline,
  type TerraformSettings,
} from "@nsgfw/model/environments";

export type ArmReader = Pick<ReturnType<typeof deploymentArm>, "get">;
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
  kind?: string;
}
export interface Stage {
  version: number;
  position: number;
  write_ids: string[];
  files: Record<string, string>;
  pull: PullRequest | null;
  expired?: boolean;
  status: "publishing" | "open" | "merged";
}

export async function stageFiles(
  db: Db,
  env: string,
  settings: TerraformSettings,
  stage: Pick<Stage, "version" | "position">,
  writes: Pick<PlannedWrite, "resource_id" | "target" | "engine_value">[],
  contractEngineVersion = engineVersion,
  extraRoots: readonly string[] = [],
) {
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const deployed = await db
    .selectFrom("deployed_state")
    .selectAll()
    .where("environment_id", "=", env)
    .execute();
  const resources = new Map<string, { value: Value; arm: ArmTarget }>();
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
  const touched = new Set([
    ...extraRoots,
    ...writes.map((write) =>
      terraformRoot(
        settings.pathPattern,
        write.resource_id.split("/")[2]?.toLowerCase() ?? "",
      ),
    ),
  ]);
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
    engineVersion: contractEngineVersion,
    revision: "v" + String(stage.version) + "-step" + String(stage.position),
    roots: [...roots.values()],
  });
}

async function observeStage(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  stage: Stage,
  git: Pick<RepositoryWriter, "readFile" | "pullRequest">,
  arm: ArmReader,
  latestVersion: number,
) {
  const { rows: writes } = await sql<PlannedWrite>`
    select id,kind,resource_id,target,engine_value from arm_resource_write
    where environment_id=${env} and version=${stage.version} and id=any(${stage.write_ids}::text[])
  `.execute(trx);
  const targets = new Map(
    writes.map((write) => [write.resource_id.toLowerCase(), write.target]),
  );
  let matched = false;
  if (
    !stage.expired &&
    stage.pull &&
    writes.length > 0 &&
    writes.length === stage.write_ids.length
  ) {
    try {
      const baselines = await stageBaselines(trx, tenant, env, settings, stage);
      const mergeSha =
        stage.pull.mergeSha ??
        (await git
          .pullRequest(settings, stage.pull.number)
          .then((pull) =>
            pull.state === "merged" ? pull.mergeSha : undefined,
          ));
      if (!mergeSha) throw new Error("Missing Terraform merge SHA");
      const files = Object.entries(stage.files);
      const firstFile = files[0]?.[1];
      const identity =
        firstFile &&
        (JSON.parse(firstFile) as {
          contractVersion?: unknown;
          engineVersion?: unknown;
        });
      if (
        !identity ||
        identity.contractVersion !== settings.contractVersion ||
        typeof identity.engineVersion !== "string" ||
        !identity.engineVersion
      )
        throw new Error("Unsupported Terraform stage contract");
      // The published bytes bind the engine metadata to the contract. Read
      // the merge commit itself: the current branch may already have moved.
      matched = true;
      for (const [path, bytes] of files) {
        const merged = await git.readFile(settings, path, mergeSha);
        if (merged !== bytes) {
          matched = false;
          break;
        }
      }
      if (matched) {
        // Replay the persisted stage identity. The same contract format can
        // outlive the engine binary that originally published the stage.
        const expected = await stageFiles(
          trx,
          env,
          settings,
          stage,
          writes,
          identity.engineVersion,
        );
        matched =
          Object.keys(expected).length === Object.keys(stage.files).length &&
          Object.entries(expected).every(
            ([path, bytes]) => stage.files[path] === bytes,
          );
      }
      if (matched) {
        for (const bytes of Object.values(stage.files)) {
          // These bytes have just been verified at the immutable merge SHA
          // and against the renderer used for this stage's engine metadata.
          const contract = JSON.parse(bytes) as {
            nsgs: Record<
              string,
              {
                location: string;
                flushConnection: boolean;
                tags: Record<string, string>;
                securityRules: Extract<ArmTarget, { kind: "nsg" }>["rules"];
              }
            >;
            subnetAssociations: Record<string, { nsgKey: string }>;
          };
          for (const [id, nsg] of Object.entries(contract.nsgs))
            targets.set(id, {
              kind: "nsg",
              location: nsg.location,
              flushConnection: nsg.flushConnection,
              tags: nsg.tags,
              rules: nsg.securityRules,
            });
          for (const [id, association] of Object.entries(
            contract.subnetAssociations,
          ))
            targets.set(id, { kind: "subnet", nsgId: association.nsgKey });
        }
        const scopedResources = new Set(
          [...baselines.keys()].map((id) => id.toLowerCase()),
        );
        if ([...targets.keys()].some((id) => !scopedResources.has(id)))
          throw new TerraformMembershipChanged(
            "Terraform target is outside the stage's verified resources.",
          );
        for (const [id, target] of targets) {
          const live = await arm.get(id);
          const props = live?.properties as
            | { provisioningState?: unknown; securityRules?: unknown }
            | undefined;
          const state = props?.provisioningState;
          if (
            (live && (!props || typeof props !== "object")) ||
            (target?.kind === "nsg" && !Array.isArray(props?.securityRules)) ||
            (state !== undefined &&
              (typeof state !== "string" ||
                state.toLowerCase() !== "succeeded")) ||
            !armMatches(live, target)
          ) {
            matched = false;
            break;
          }
        }
      }
    } catch {
      // An incomplete provider read cannot advance the checkpoint.
      matched = false;
    }
  }
  const {
    rows: [deadline],
  } = await sql<{ expired: boolean }>`
    select merged_at + ${settings.applyTimeoutMinutes} * interval '1 minute' <= clock_timestamp() as expired
    from terraform_stage where environment_id=${env} and version=${stage.version} and position=${stage.position}
  `.execute(trx);
  if (!matched && !deadline?.expired) return;
  const observed = matched && !deadline?.expired;
  const failure =
    "Terraform pull request merged, but Azure did not show the contract before the apply timeout.";
  if (observed) {
    for (const [id, target] of targets) {
      if (!target) continue;
      await sql`update deployed_state set arm_state=${JSON.stringify(target)}::jsonb
        where environment_id=${env} and kind=${target.kind}
        and lower(resource_id)=${id} and arm_state is distinct from ${JSON.stringify(target)}::jsonb`.execute(
        trx,
      );
    }
    for (const write of writes) {
      const kind = write.kind === "associateSubnet" ? "subnet" : "nsg";
      const target = targets.get(write.resource_id.toLowerCase());
      if (target && write.engine_value)
        await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state,confirmed_at)
          values(${env},${kind},coalesce((select resource_id from deployed_state where environment_id=${env} and kind=${kind} and lower(resource_id)=lower(${write.resource_id})),${write.resource_id}),${JSON.stringify(write.engine_value)}::jsonb,${JSON.stringify(target)}::jsonb,statement_timestamp())
          on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state,confirmed_at=excluded.confirmed_at`.execute(
          trx,
        );
      else
        await sql`delete from deployed_state where environment_id=${env} and kind=${kind} and lower(resource_id)=lower(${write.resource_id})`.execute(
          trx,
        );
    }
  }
  await sql`update arm_resource_write set status=${observed ? "confirmed" : "failed"},
    confirmed_at=case when ${observed} then statement_timestamp() end,
    succeeded_at=case when ${observed} then statement_timestamp() end,
    error=${observed ? null : failure}
    where environment_id=${env} and version=${stage.version} and id=any(${stage.write_ids}::text[])`.execute(
    trx,
  );
  await sql`update terraform_stage set status=${observed ? "observed" : "applyTimeout"}
    where environment_id=${env} and version=${stage.version} and position=${stage.position}`.execute(
    trx,
  );
  await sql`update arm_deployment set
    status=case when not ${observed} then 'failed'
      when not exists(select from arm_resource_write w where w.environment_id=${env} and w.version=${stage.version} and w.status<>'confirmed') then 'deployed'
      when ${stage.version < latestVersion} then 'superseded' else status end,
    error=${observed ? null : failure}
    where environment_id=${env} and version=${stage.version}`.execute(trx);
}

class TerraformDrift extends Error {}

export async function stageBaselines(
  db: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  stage: Pick<Stage, "version" | "files" | "write_ids" | "pull">,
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

/** Drift that the Version's Change set adopted or its committer confirmed. */
function acceptedDrift(
  id: string,
  live: Awaited<ReturnType<ArmReader["get"]>>,
  checkpoints: Awaited<ReturnType<typeof terraformDriftCheckpoints>>,
  accepted: Awaited<ReturnType<typeof terraformAcceptedDrift>>,
) {
  const key = id.toLowerCase();
  const checkpoint = checkpoints.get(key);
  if (!checkpoint?.baseline) return false;
  let differences;
  try {
    differences = armDifferences(live, checkpoint.baseline);
  } catch {
    return false;
  }
  const adopted = accepted.adopted.get(key);
  if (adopted && adoptedOnly(differences, adopted)) return true;
  const confirmed = accepted.confirmed.get(key);
  return (
    confirmed !== undefined &&
    confirmed === terraformDriftHash(checkpoint.checkpoint, differences)
  );
}

async function precheck(
  db: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryReader,
  stage: Stage,
  armReader: ArmReader,
) {
  const baselines = await stageBaselines(db, tenant, env, settings, stage);
  // The base branch can change after the last Drift poll.
  const edits = await liveContractEdits(
    db,
    tenant,
    env,
    git,
    Object.keys(stage.files),
  );
  if (!edits)
    throw new TerraformDrift(
      "The last comparison of the Data contract files was unavailable. A hand edit cannot be ruled out.",
    );
  const unconfirmed = await terraformUnconfirmedEdits(
    db,
    env,
    stage.version,
    edits,
  );
  const [edited] = unconfirmed.automatic ? [] : unconfirmed.paths;
  if (edited)
    throw new TerraformDrift(
      "The Data contract file " +
        edited +
        " holds a hand edit that the Commit did not confirm. A new Commit must confirm the hand edit.",
    );
  const accepted = await terraformAcceptedDrift(db, env, stage.version);
  const checkpoints =
    accepted.adopted.size || accepted.confirmed.size
      ? await terraformDriftCheckpoints(db, env)
      : undefined;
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
    if (
      !armMatches(live, baseline) &&
      !(checkpoints && acceptedDrift(id, live, checkpoints, accepted))
    )
      throw new TerraformDrift("Drift: " + id);
  }
  // The hand edits an automatic Version restores without a confirmation.
  return unconfirmed.automatic ? unconfirmed.paths : [];
}

async function foreignMerge(
  settings: TerraformSettings,
  git: Pick<RepositoryWriter, "changedFiles">,
  stage: Pick<Stage, "files">,
  observed: PullRequest,
  expectedHead: string,
) {
  if (observed.state !== "merged") return;
  if (observed.headSha !== expectedHead)
    return "Terraform pull request merged with an unexpected head.";
  // A merge that cannot be verified fails the step instead of polling
  // forever; transient provider errors still propagate and retry.
  if (!observed.mergeSha)
    return "Terraform pull request merged without a merge commit.";
  let changed: string[];
  try {
    changed = await git.changedFiles(settings, observed.mergeSha);
  } catch (error) {
    if (!(error instanceof UnverifiableRevision)) throw error;
    return "Terraform merge could not be verified: " + error.message;
  }
  if (changed.some((path) => !Object.hasOwn(stage.files, path)))
    return "Terraform pull request merged with files outside its step.";
}

export async function terraformStep(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryWriter,
  armReader: ArmReader,
  deadlineOnly = false,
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
    select version,position,write_ids,files,pull,status,
      merged_at + ${settings.applyTimeoutMinutes} * interval '1 minute' <= clock_timestamp() as expired from terraform_stage
    where environment_id=${env} and status in ('publishing','open','merged')
  `.execute(trx)
  ).rows[0];
  const batchExempt =
    !deadlineOnly &&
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
  const overwrite = await terraformOverwriteStep(
    trx,
    tenant,
    env,
    settings,
    git,
    armReader,
    { ...job, batched },
    active,
    deadlineOnly,
  );
  if (overwrite !== null) return overwrite;
  if (active?.status === "merged") {
    if (deadlineOnly && !active.expired) return;
    await observeStage(
      trx,
      tenant,
      env,
      settings,
      active,
      git,
      armReader,
      job.version,
    );
    return active.expired === true;
  }
  if (deadlineOnly) return;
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
        // The merge gate reads the files again; the opening records the restore.
        beforeCreate: async () => {
          await auditRestoredHandEdits(
            trx,
            tenant,
            env,
            stage.version,
            await precheck(trx, tenant, env, settings, git, stage, armReader),
          );
        },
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
    // Azure DevOps auto-complete has no head guard and survives a push.
    const moved = observed.headSha !== expectedHead;
    if (moved)
      rejection = "Terraform pull request branch changed after publication.";
    try {
      if (!superseded && !moved) {
        await stageBaselines(trx, tenant, env, settings, stage);
        if (active.pull && settings.autoMerge)
          await git.mergeWhenAllowed(
            settings,
            observed.number,
            expectedHead,
            async () => {
              await precheck(trx, tenant, env, settings, git, stage, armReader);
            },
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
      if (moved) await git.cancelAutoMerge?.(settings, observed.number);
      await git.close(settings, observed.number);
      observed = await git.pullRequest(settings, observed.number);
    }
  }
  const foreign = await foreignMerge(
    settings,
    git,
    active,
    observed,
    expectedHead,
  );
  rejection = foreign ?? rejection;
  const status = foreign ? "closed" : observed.state;
  // opened_at records a charged admission. Keep pure closing PRs out of
  // the window without adding metadata to the observation watcher's receipt.
  const chargeWindow =
    !active.pull && !(active.version === job.version && batchExempt);
  await sql`update terraform_stage set pull=${JSON.stringify(foreign ? observed : { ...observed, headSha: expectedHead })}::jsonb,
    opened_at=case when ${chargeWindow} then coalesce(opened_at,clock_timestamp()) else opened_at end, status=${status}, merged_at=case when ${status}='merged' then coalesce(${observed.mergedAt ?? null}::timestamptz,clock_timestamp()) end
    where environment_id=${env} and version=${active.version} and position=${active.position}`.execute(
    trx,
  );
  if (status !== "closed") return;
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
