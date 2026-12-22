import {
  TerraformMembershipChanged,
  terraformMembership,
} from "./terraform-membership.js";
import { terraformOverwriteStep } from "./terraform-overwrite.js";
import {
  mergedInRecovery,
  recoveryMergeFailure,
  releaseRecoveryPull,
} from "./terraform-recovery.js";
import {
  armDifferences,
  armMatches,
  ipv6OnlyAsgs,
  type deploymentArm,
} from "@nsgfw/azure";
import { sql } from "kysely";
import { renderDataContracts, type RootTarget } from "@nsgfw/contract";
import {
  engineVersion,
  type ManagedAsgState,
  type ManagedNsg,
  type MemberNic,
  type WriteState,
} from "@nsgfw/engine";
import {
  ForeignBranch,
  UnverifiableRevision,
  type PullRequest,
  type RepositoryReader,
  type RepositoryWriter,
} from "@nsgfw/git";
import {
  armWriteWaits,
  auditRestoredHandEdits,
  confirmMemberBarriers,
  deployedBaseline,
  environmentCatalog,
  memberBarrier,
  scaleSetNicRow,
  publicationLock,
  readableMember,
  RecoveryWriteHeld,
  terraformAcceptedDrift,
  terraformContractPath,
  terraformDriftCheckpoints,
  terraformDriftHash,
  terraformPlanClosesOnly,
  terraformUnconfirmedEdits,
  verifyHandoverMarkers,
  watchedDeployedState,
  withRecoveryWrite,
  type openDatabase,
} from "@nsgfw/db";
import { handoverReader } from "./recovery-handover.js";
import { boundedMap } from "./bounded-map.js";
import { adoptedOnly } from "./deployment-precheck.js";
import { precheckConcurrency } from "./policy-precheck.js";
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
  engine_value: Value | ManagedAsgState | MemberNic | null;
  dependencies: {
    id?: string;
    peerEnvironment?: string;
    seconds?: number;
    version?: number;
  }[];
  ready: boolean;
  kind?: string;
  member_baseline?: ArmBaseline | null;
}
const memberKinds = new Set(["createAsg", "deleteAsg", "updateNic"]);
const isMember = (write: Pick<PlannedWrite, "kind">) =>
  memberKinds.has(write.kind ?? "");

interface MemberRow {
  kind: "asg" | "nic";
  resource_id: string;
  value: ManagedAsgState | MemberNic;
  arm_state: ArmTarget;
  readable: boolean;
}
/** Managed ASGs and memberships the tool confirmed in the Environment (ADR
 * 0024). No root writes a scale-set interface. The contract keeps those whose
 * subscription left, because dropping them would destroy them, but nothing
 * can compare them with Azure. */
async function deployedMembers(db: Db, env: string) {
  const { rows } =
    await sql<MemberRow>`select kind,resource_id,value,arm_state,${readableMember("m")} readable
    from deployed_member m where environment_id=${env} and not ${scaleSetNicRow(sql`resource_id`)} order by kind,resource_id`.execute(
      db,
    );
  return rows;
}
/** Membership the tool confirmed in the roots. Every apply of a root writes
 * it again, so Azure must still show it (ADR 0010). */
export async function rootMembers(
  db: Db,
  env: string,
  settings: TerraformSettings,
  roots: ReadonlySet<string>,
) {
  const targets = new Map<string, ArmTarget>();
  for (const row of await deployedMembers(db, env)) {
    const id = row.resource_id.toLowerCase();
    if (
      row.readable &&
      roots.has(terraformRoot(settings.pathPattern, id.split("/")[2] ?? "")) &&
      (row.kind === "asg" || (row.value as MemberNic).asgs.length)
    )
      targets.set(id, row.arm_state);
  }
  return targets;
}
/** An association that Azure shows outside the Terraform state. */
export interface MemberImport {
  networkInterfaceId: string;
  asgId: string;
}
export const importKey = (pair: MemberImport) =>
  pair.networkInterfaceId.toLowerCase() + "|" + pair.asgId.toLowerCase();

export interface Stage {
  version: number;
  position: number;
  write_ids: string[];
  files: Record<string, string>;
  pull: PullRequest | null;
  expired?: boolean;
  status: "publishing" | "open" | "merged";
  /** The previous Instance opened it before the database was copied. */
  copied?: boolean;
  /** Associations this stage's files import, persisted so that the
   * observation replays the same files (ADR 0010). */
  member_imports: MemberImport[];
}

export async function stageFiles(
  db: Db,
  env: string,
  settings: TerraformSettings,
  stage: Pick<Stage, "version" | "position">,
  writes: Pick<
    PlannedWrite,
    "resource_id" | "kind" | "target" | "engine_value"
  >[],
  contractEngineVersion = engineVersion,
  extraRoots: readonly string[] = [],
  imports: readonly MemberImport[] = [],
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
  // Every pull request carries the whole root: later steps keep their
  // Deployed membership (ADR 0010).
  const asgs = new Map<string, { value: ManagedAsgState; arm: ArmTarget }>();
  const nics = new Map<string, MemberNic>();
  for (const row of await deployedMembers(db, env)) {
    const id = row.resource_id.toLowerCase();
    if (row.kind === "asg")
      asgs.set(id, { value: row.value as ManagedAsgState, arm: row.arm_state });
    else nics.set(id, row.value as MemberNic);
  }
  for (const write of writes) {
    const { resource_id, target, engine_value } = write;
    const id = resource_id.toLowerCase();
    if (isMember(write)) {
      if (write.kind === "updateNic" && engine_value)
        nics.set(id, engine_value as MemberNic);
      else if (write.kind === "createAsg" && target && engine_value)
        asgs.set(id, { value: engine_value as ManagedAsgState, arm: target });
      else if (write.kind === "deleteAsg") asgs.delete(id);
      continue;
    }
    if (target && engine_value)
      resources.set(id, { value: engine_value as Value, arm: target });
    else resources.delete(id);
  }
  type Root = {
    root: string;
    nsgs: RootTarget["nsgs"][number][];
    subnetAssociations: RootTarget["subnetAssociations"][number][];
    asgs: RootTarget["asgs"][number][];
    asgMemberships: RootTarget["asgMemberships"][number][];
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
  const rootOf = (id: string) =>
    roots.get(terraformRoot(settings.pathPattern, id.split("/")[2] ?? ""));
  for (const [id, { value, arm }] of asgs) {
    const root = rootOf(id);
    if (!root || arm.kind !== "asg") continue;
    const location = arm.location ?? value.location;
    if (!location) throw new Error("Incomplete Terraform ASG target");
    root.asgs.push({
      id: value.id,
      location,
      contentVersion: Number(arm.tags["nsgfw-version"]),
    });
  }
  // One association per atom: a network interface in one Managed ASG. The
  // provider writes it on the IPv4 IP configurations (ADR 0006).
  for (const [id, nic] of nics)
    for (const asg of nic.asgs)
      rootOf(id)?.asgMemberships.push({
        networkInterfaceId: nic.nicId,
        asgId: asg,
      });
  for (const pair of imports) {
    const root = rootOf(pair.networkInterfaceId.toLowerCase());
    if (!root) continue;
    const index = root.asgMemberships.findIndex(
      (m) => importKey(m) === importKey(pair),
    );
    const entry = {
      ...(root.asgMemberships[index] ?? pair),
      importExisting: true,
    };
    if (index < 0) root.asgMemberships.push(entry);
    else root.asgMemberships[index] = entry;
  }
  return renderDataContracts({
    instanceId: instance.id,
    engineVersion: contractEngineVersion,
    revision: "v" + String(stage.version) + "-step" + String(stage.position),
    roots: [...roots.values()],
  });
}

/** The NSGs and associations that a Data contract file writes. */
function contractTargets(bytes: string) {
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
  const targets = new Map<string, ArmTarget>();
  for (const [id, nsg] of Object.entries(contract.nsgs))
    targets.set(id, {
      kind: "nsg",
      location: nsg.location,
      flushConnection: nsg.flushConnection,
      tags: nsg.tags,
      rules: nsg.securityRules,
    });
  for (const [id, association] of Object.entries(contract.subnetAssociations))
    targets.set(id, { kind: "subnet", nsgId: association.nsgKey });
  return targets;
}

/** Whether Azure shows the target, completely read and provisioned. */
function azureShows(
  live: Awaited<ReturnType<ArmReader["get"]>>,
  target: ArmTarget | null,
) {
  const props = live?.properties as
    { provisioningState?: unknown; securityRules?: unknown } | undefined;
  const state = props?.provisioningState;
  return !(
    (live && (!props || typeof props !== "object")) ||
    (target?.kind === "nsg" && !Array.isArray(props?.securityRules)) ||
    (state !== undefined &&
      (typeof state !== "string" || state.toLowerCase() !== "succeeded")) ||
    !armMatches(live, target)
  );
}

/** Checkpoint an NSG or subnet write that Azure shows. */
async function deployNetworkWrite(
  trx: Db,
  env: string,
  write: Pick<PlannedWrite, "resource_id" | "engine_value" | "kind">,
  target: ArmTarget | null | undefined,
) {
  const kind = write.kind === "associateSubnet" ? "subnet" : "nsg";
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

/** Checkpoint a Managed ASG or membership write that Azure shows. As in ARM
 * mode, a network interface that left every Managed ASG keeps its row for
 * waits in other Environments. */
async function deployMemberWrite(
  trx: Db,
  env: string,
  write: Pick<PlannedWrite, "resource_id" | "engine_value" | "kind">,
  target: ArmTarget | null | undefined,
) {
  const kind = write.kind === "updateNic" ? "nic" : "asg";
  if (target && write.engine_value)
    await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
      values(${env},${kind},${write.resource_id},${JSON.stringify(write.engine_value)}::jsonb,${JSON.stringify(target)}::jsonb,clock_timestamp())
      on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state,confirmed_at=excluded.confirmed_at`.execute(
      trx,
    );
  else
    await sql`delete from deployed_member where environment_id=${env} and kind=${kind} and lower(resource_id)=lower(${write.resource_id})`.execute(
      trx,
    );
}

interface LateWrite {
  version: number;
  copied: boolean;
  bytes: string;
  id: string;
  kind: string;
  resource_id: string;
  target: ArmTarget | null;
  engine_value: Value | ManagedAsgState | null;
}

/** The unconfirmed writes that confirmLateStages can confirm. */
async function lateWrites(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  copiedOnly: boolean,
) {
  let membership: Awaited<ReturnType<typeof terraformMembership>>;
  try {
    membership = await terraformMembership(trx, tenant, env);
  } catch (error) {
    if (error instanceof TerraformMembershipChanged) return [];
    throw error;
  }
  const verified = new Set(
    membership.subscriptions.filter((sub) => membership.completed.has(sub)),
  );
  const paths = new Set(
    [...verified].map((sub) =>
      terraformContractPath(terraformRoot(settings.pathPattern, sub)),
    ),
  );
  const late: LateWrite[] = [];
  for (const path of paths) {
    // A plan orders its writes from the Deployed state it read. An unfinished
    // plan of another Version stays valid only where it writes the same
    // content. For what a copied stage created, a failed one is planned again
    // with its Retry (prepareDeployment).
    const { rows } = await sql<LateWrite>`
      select s.version,s.copied,s.files->>${path} as bytes,w.id,w.kind,w.resource_id,w.target,w.engine_value
      from terraform_stage s join arm_resource_write w
        on w.environment_id=s.environment_id and w.version=s.version and w.id=any(s.write_ids)
      cross join (select version,status,write_order_recorded from arm_deployment
        where environment_id=${env} order by version desc limit 1) job
      where s.environment_id=${env} and s.status='applyTimeout' and s.pull->>'state'='merged'
        and w.status<>'confirmed' and (s.copied or not ${copiedOnly})
        and case when not s.copied then not w.kind=any(${[...memberKinds]}::text[])
          when w.kind='createAsg' then not exists(select from deployed_member m
            where m.environment_id=${env} and m.kind='asg' and lower(m.resource_id)=lower(w.resource_id))
          else w.target is not null and not w.kind=any(${[...memberKinds]}::text[]) and not exists(select from deployed_state s
            where s.environment_id=${env} and lower(s.resource_id)=lower(w.resource_id) and ${watchedDeployedState}) end
        and s.files ? ${path}
        and not exists(select from terraform_stage o where o.environment_id=${env} and o.status='observed'
          and o.pull->>'state'='merged' and (o.version,o.position)>(s.version,s.position) and o.files ? ${path})
        and (job.version=s.version or job.status in ('deployed','superseded') or (s.copied and job.status='failed')
          or not (job.write_order_recorded or exists(select from arm_resource_write p where p.environment_id=${env}
            and p.version=job.version and p.id not like 'overwrite/%'))
          or exists(select from arm_resource_write p where p.environment_id=${env} and p.version=job.version
            and lower(p.resource_id)=lower(w.resource_id) and p.engine_value is not distinct from w.engine_value))
      order by w.kind='associateSubnet',s.version desc,s.position desc`.execute(
      trx,
    );
    late.push(
      ...rows.filter((write) => {
        const sub = write.resource_id.split("/")[2]?.toLowerCase() ?? "";
        return (
          verified.has(sub) &&
          terraformContractPath(terraformRoot(settings.pathPattern, sub)) ===
            path
        );
      }),
    );
  }
  return late;
}

/** What the merged contract of a late write put on its resource. */
function mergedTarget({
  bytes,
  resource_id,
  target,
}: LateWrite): ArmTarget | null {
  const id = resource_id.toLowerCase();
  if (target?.kind === "asg") {
    const asg = (
      JSON.parse(bytes) as {
        asgs?: Record<
          string,
          { location: string; tags: Record<string, string> }
        >;
      }
    ).asgs?.[id];
    return asg ? { kind: "asg", location: asg.location, tags: asg.tags } : null;
  }
  return (
    contractTargets(bytes).get(id) ??
    (target?.kind === "subnet" ? { kind: "subnet", nsgId: null } : null)
  );
}

/**
 * A merged stage that ended with the apply timeout can still reach Azure when
 * the pipeline applies it late. Its NSGs and associations then exist in Azure
 * and in the Terraform state, but not in the Deployed state, so the pre-check
 * would stop every later stage of the root, and a contract without them would
 * destroy them. This confirms each such write whose exact target Azure shows,
 * as the observation would have, before the next plan reads the Deployed
 * state. Only stages after the root's last observed one count, under its
 * current path. Managed ASGs and memberships stay with terraformAhead.
 *
 * A copied stage is the previous Instance's. What it changed on a resource
 * that Drift detection watches stays Drift until someone reviews it. The
 * NSGs, associations and Managed ASGs it created have no checkpoint to drift
 * from, and every later Commit and stage would stop at them, so they are
 * confirmed here. The checkpoint gets this Instance's marker; the Handover
 * listed the old one as accepted until the next pull request replaces it.
 */
export async function confirmLateStages(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  arm: ArmReader,
  copiedOnly = false,
) {
  const late = await lateWrites(trx, tenant, env, settings, copiedOnly);
  if (!late.length) return;
  const { id: instance } = await trx
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const confirmed = new Set<string>();
  const versions = new Set<number>();
  for (const write of late) {
    const id = write.resource_id.toLowerCase();
    if (confirmed.has(id)) continue;
    let { target } = write;
    const live = await arm.get(write.resource_id).catch(() => undefined);
    if (
      live === undefined ||
      !azureShows(live, mergedTarget(write)) ||
      !azureShows(live, target)
    )
      continue;
    // The contract holds an association only together with its NSG.
    if (
      target?.kind === "subnet" &&
      target.nsgId &&
      !(
        await sql`select from deployed_state where environment_id=${env} and kind='nsg'
          and lower(resource_id)=lower(${target.nsgId})`.execute(trx)
      ).rows.length
    )
      continue;
    if (write.copied && target && "tags" in target)
      target = {
        ...target,
        tags: { ...target.tags, "nsgfw-managed-by": instance },
      };
    await (isMember(write) ? deployMemberWrite : deployNetworkWrite)(
      trx,
      env,
      write,
      target,
    );
    await sql`update arm_resource_write set status='confirmed',error=null,
      confirmed_at=statement_timestamp(),succeeded_at=statement_timestamp()
      where environment_id=${env} and version=${write.version} and id=${write.id}`.execute(
      trx,
    );
    // A Version planned before expects no ASG here and writes the same one.
    if (write.kind === "createAsg")
      await sql`update arm_resource_write set member_baseline=${JSON.stringify(target)}::jsonb
        where environment_id=${env} and version=(select max(version) from arm_deployment where environment_id=${env})
          and kind='createAsg' and status in ('pending','failed') and lower(resource_id)=${id}`.execute(
        trx,
      );
    confirmed.add(id);
    versions.add(write.version);
  }
  if (!versions.size) return;
  await sql`update terraform_stage s set status='observed'
    where s.environment_id=${env} and s.version=any(${[...versions]}::int[]) and s.status='applyTimeout'
      and s.pull->>'state'='merged' and cardinality(s.write_ids)>0
      and not exists(select from arm_resource_write w where w.environment_id=${env} and w.version=s.version
        and w.id=any(s.write_ids) and w.status<>'confirmed')`.execute(trx);
  await sql`update arm_deployment d set status='deployed',error=null
    where d.environment_id=${env} and d.version=any(${[...versions]}::int[])
      and not exists(select from arm_resource_write w where w.environment_id=${env} and w.version=d.version
        and w.status<>'confirmed')`.execute(trx);
}

/**
 * Confirms what copied pull requests created, with the Drift poll and not only
 * before a plan: the next Commit already checks its writes against Azure, and
 * it would find a resource where the Deployed state has none.
 */
export async function takeOverCopiedStages(
  db: Db,
  tenant: string,
  env: string,
  arm: ArmReader,
) {
  const [entry] = await environmentCatalog(db, tenant, env);
  const settings = entry?.environment.terraform;
  if (!settings) return;
  const late = await lateWrites(db, tenant, env, settings, true);
  if (!late.length) return;
  // Azure is read before the publication lock is taken.
  const lives = new Map<string, Awaited<ReturnType<ArmReader["get"]>>>();
  await boundedMap(
    [...new Set(late.map((write) => write.resource_id))],
    precheckConcurrency,
    async (id) => {
      const live = await arm.get(id).catch(() => undefined);
      if (live !== undefined) lives.set(id, live);
    },
  );
  try {
    await withRecoveryWrite(
      db,
      "automatic",
      async (_resource, trx) => {
        await publicationLock.execute(trx);
        const active =
          await sql`select from terraform_stage where environment_id=${env}
          and status in ('publishing','open','merged')`.execute(trx);
        if (active.rows.length) return;
        await confirmLateStages(
          trx,
          tenant,
          env,
          settings,
          {
            get: (id) => {
              const live = lives.get(id);
              return live === undefined
                ? Promise.reject(new Error("Unread Azure resource"))
                : Promise.resolve(live);
            },
          },
          true,
        );
      },
      env,
    );
  } catch (error) {
    if (!(error instanceof RecoveryWriteHeld)) throw error;
  }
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
          [],
          stage.member_imports,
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
          for (const [id, target] of contractTargets(bytes))
            targets.set(id, target);
        }
        // Membership the step leaves alone must still show in Azure.
        for (const [id, target] of await rootMembers(
          trx,
          env,
          settings,
          stageRoots(stage),
        ))
          if (!targets.has(id)) targets.set(id, target);
        const scopedResources = new Set(
          [...baselines.keys()].map((id) => id.toLowerCase()),
        );
        if ([...targets.keys()].some((id) => !scopedResources.has(id)))
          throw new TerraformMembershipChanged(
            "Terraform target is outside the stage's verified resources.",
          );
        for (const [id, target] of targets) {
          if (!azureShows(await arm.get(id), target)) {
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
    await verifyHandoverMarkers(trx, env, [...targets.keys()]);
    for (const [id, target] of targets) {
      if (!target || target.kind === "asg" || target.kind === "nic") continue;
      await sql`update deployed_state set arm_state=${JSON.stringify(target)}::jsonb
        where environment_id=${env} and kind=${target.kind}
        and lower(resource_id)=${id} and arm_state is distinct from ${JSON.stringify(target)}::jsonb`.execute(
        trx,
      );
    }
    for (const write of writes) {
      if (isMember(write)) {
        await deployMemberWrite(trx, env, write, write.target);
        continue;
      }
      await deployNetworkWrite(
        trx,
        env,
        write,
        targets.get(write.resource_id.toLowerCase()),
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

function stageRoots(stage: Pick<Stage, "files">) {
  return new Set(
    Object.keys(stage.files).map((path) =>
      path === "nsgfw.contract.json"
        ? "."
        : path.slice(0, -"/nsgfw.contract.json".length),
    ),
  );
}

export async function stageBaselines(
  db: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  stage: Pick<Stage, "version" | "files" | "write_ids" | "pull">,
) {
  const touched = stageRoots(stage);
  const inRoot = (id: string) =>
    touched.has(
      terraformRoot(settings.pathPattern, id.toLowerCase().split("/")[2] ?? ""),
    );
  const deployed = await db
    .selectFrom("deployed_state")
    .selectAll()
    .where("environment_id", "=", env)
    .execute();
  const { rows } = await sql<{
    resource_id: string;
    kind: string;
    member_baseline: ArmBaseline | null;
  }>`select resource_id,kind,member_baseline from arm_resource_write
    where environment_id=${env} and version=${stage.version} and id=any(${stage.write_ids}::text[])`.execute(
    db,
  );
  const baselines = new Map<string, ArmBaseline | null>();
  for (const row of deployed)
    if (inRoot(row.resource_id))
      baselines.set(
        row.resource_id,
        deployedBaseline(row.arm_state, row.value),
      );
  // Every apply of the root reapplies its memberships, so the Drift
  // pre-check covers them too (ADR 0010).
  for (const row of await deployedMembers(db, env))
    if (
      row.readable &&
      inRoot(row.resource_id) &&
      (row.kind === "asg" || (row.value as MemberNic).asgs.length)
    )
      baselines.set(row.resource_id, row.arm_state);
  const tracked = new Map(
    [...baselines.keys()].map((id) => [id.toLowerCase(), id]),
  );
  for (const write of rows) {
    const id = write.resource_id.toLowerCase();
    // A membership write expects its own baseline, as at ARM dispatch.
    if (isMember(write)) {
      const known = tracked.get(id);
      if (known !== undefined) baselines.delete(known);
      baselines.set(write.resource_id, write.member_baseline);
      tracked.set(id, write.resource_id);
    } else if (!tracked.has(id)) baselines.set(write.resource_id, null);
  }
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

/** The provider writes a network interface only when the apply creates or
 * deletes one of its associations: for a membership write of the step, or
 * where Azure differs from its confirmed membership. That write copies the
 * ASGs of an IPv6 IP configuration onto the IPv4 ones (ADR 0006). */
export function ipv6UnionRefusal(
  id: string,
  live: Awaited<ReturnType<ArmReader["get"]>>,
  baseline: ArmBaseline | null,
  written: boolean,
) {
  if (!live || baseline?.kind !== "nic") return undefined;
  if (
    !written &&
    !armDifferences(live, baseline).some((difference) =>
      difference.field.startsWith("applicationSecurityGroups/"),
    )
  )
    return undefined;
  return ipv6CopyRefusal(id, live);
}

/** The refusal for a network interface that the apply writes. */
export function ipv6CopyRefusal(
  id: string,
  live: Awaited<ReturnType<ArmReader["get"]>>,
) {
  if (!live) return undefined;
  const copied = ipv6OnlyAsgs(live);
  return copied.length
    ? "Terraform would copy ASGs from an IPv6 IP configuration of " +
        id +
        " onto its IPv4 IP configurations: " +
        copied.join(", ")
    : undefined;
}

/** An import of an association that Azure no longer shows fails the apply. */
export function importRefusal(
  pair: MemberImport,
  live: Awaited<ReturnType<ArmReader["get"]>>,
) {
  const asg = pair.asgId.toLowerCase();
  const shown = (() => {
    try {
      return (
        !!live &&
        armDifferences(live, { kind: "nic", asgs: [], managed: [asg] }).some(
          (d) => d.field === "applicationSecurityGroups/" + asg,
        )
      );
    } catch {
      return false;
    }
  })();
  return shown
    ? undefined
    : "Terraform would import an association that Azure no longer shows: " +
        pair.networkInterfaceId +
        " in " +
        pair.asgId;
}

/** Confirmed membership Drift that no apply of the step settles: an
 * association someone attached by hand outside the Terraform state that the
 * Data contract leaves out, which the apply cannot delete, or keeps while
 * Azure shows it on some IPv4 IP configurations only, which an import leaves
 * as it is. The step would end with the apply timeout; the Overwrite of the
 * root removes such an association (ADR 0010). */
function attachedRefusal(
  id: string,
  live: Awaited<ReturnType<ArmReader["get"]>>,
  baseline: ArmBaseline | null,
  ahead: ReadonlyMap<string, boolean>,
  files: Record<string, string>,
) {
  if (baseline?.kind !== "nic") return undefined;
  let differences;
  try {
    differences = armDifferences(live, baseline);
  } catch {
    return undefined;
  }
  const held = new Set(
    Object.values(files).flatMap((bytes) =>
      Object.keys(
        (JSON.parse(bytes) as { asgMemberships?: Record<string, unknown> })
          .asgMemberships ?? {},
      ),
    ),
  );
  for (const difference of differences) {
    const asg = /^applicationSecurityGroups\/(.+)$/.exec(difference.field)?.[1];
    if (!asg || difference.deployed !== "false") continue;
    const key = id.toLowerCase() + "|" + asg;
    if (ahead.get(key) === true) continue;
    if (!held.has(key))
      return (
        "Terraform cannot delete " +
        asg +
        ", which someone attached to " +
        id +
        " outside its state. Overwrite the root module, then retry the Deployment."
      );
    if (difference.azure === '"partial"')
      return (
        "Terraform cannot complete " +
        asg +
        ", which someone attached to some IPv4 IP configurations of " +
        id +
        " outside its state. Overwrite the root module, then retry the Deployment."
      );
  }
  return undefined;
}

/** Associations that membership writes add although Azure already shows
 * them and the Terraform state does not hold them: someone made them by
 * hand, and the Version keeps them as its committer confirmed. Creating such
 * an association fails, so the pull request imports it (ADR 0010). The
 * Drift poll's finding decides, not a live read, and the stage persists the
 * result for the observation's replay. */
async function writeImports(
  db: Db,
  env: string,
  writes: readonly Pick<
    PlannedWrite,
    "kind" | "engine_value" | "member_baseline"
  >[],
  paths: Iterable<string>,
) {
  const added = new Map<string, MemberImport>();
  for (const write of writes) {
    if (write.kind !== "updateNic" || !write.engine_value) continue;
    const nic = write.engine_value as MemberNic;
    const baseline = write.member_baseline;
    const before = new Set(
      baseline?.kind === "nic"
        ? baseline.asgs.map((asg) => asg.toLowerCase())
        : [],
    );
    for (const asg of nic.asgs)
      if (!before.has(asg.toLowerCase())) {
        const pair = { networkInterfaceId: nic.nicId, asgId: asg };
        added.set(importKey(pair), pair);
      }
  }
  if (!added.size) return [];
  const nics = [
    ...new Set([...added.values()].map((p) => p.networkInterfaceId)),
  ].map((id) => id.toLowerCase());
  const { rows } = await sql<{ key: string }>`
    select lower(d.resource_id)||'|'||lower(substr(x->>'field',length('applicationSecurityGroups/')+1)) as key
    from resource_drift d, jsonb_array_elements(d.differences) x
    where d.environment_id=${env} and d.kind='nic' and lower(d.resource_id)=any(${nics}::text[])
      and x->>'field' like 'applicationSecurityGroups/%' and x->>'deployed'='false'
      and x->>'azure' in ('true','"partial"')`.execute(db);
  const shown = new Set(rows.map((row) => row.key));
  const ahead = await terraformAhead(db, env, paths);
  return [...added]
    .filter(([key]) => shown.has(key) && ahead.get(key) !== true)
    .map(([, pair]) => pair);
}

/** Managed ASGs and memberships that the Terraform state may hold apart from
 * the Deployed state: a merged step that Azure showed only after the apply
 * timeout changed them, or an observed stage imported them, and no observed
 * stage of the root without imports came since. Azure cannot show an import, and the
 * Overwrite deletes an imported association only in its next pull request.
 * Keys follow the Data contract; the value tells whether the state holds it.
 * Only stages of the given root paths count: a root module that moved to a
 * new path starts with its own state. The walk starts at the root's last
 * observed stage without imports, so its cost follows the stages since then,
 * not the root's history. `ownOnly` leaves out the copied stages. */
export async function terraformAhead(
  db: Db,
  env: string,
  paths: Iterable<string>,
  ownOnly = false,
) {
  type Key = { held: boolean; timedOut: boolean };
  const ahead = new Map<string, boolean>();
  for (const path of paths) {
    const merged = sql`environment_id=${env}
      and status in ('observed','applyTimeout') and pull->>'state'='merged'${ownOnly ? sql` and (status='observed' or not copied)` : sql``}`;
    // From the apply of an observed stage without imports on, the state
    // holds that stage's file, and so does the Deployed state. Only the
    // timed-out and importing stages after it can set the state apart.
    // "offset 0" and the order of the conditions keep the files of older
    // stages unread.
    const {
      rows: [start],
    } = await sql<{ version: number; position: number; later: boolean }>`
      select s.version,s.position,exists(select from terraform_stage
        where (version,position)>(s.version,s.position) and ${merged} and files ? ${path}) as later
      from (select version,position,files from terraform_stage
        where ${merged} and status='observed'
        order by version desc,position desc offset 0) s
      where s.files ? ${path}
      and coalesce((s.files->>${path})::jsonb#>'{imports,asgMemberships}' in ('{}'::jsonb,'null'::jsonb),true)
      order by s.version desc,s.position desc limit 1`.execute(db);
    if (start && !start.later) continue;
    const { rows } = await sql<{ status: string; bytes: string }>`
      select status,files->>${path} as bytes from terraform_stage
      where ${start ? sql`(version,position)>=(${start.version},${start.position}) and ` : sql``}${merged}
      and files ? ${path}
      order by version,position`.execute(db);
    const keys = new Map<string, Key>();
    for (const stage of rows) {
      const contract = JSON.parse(stage.bytes) as {
        asgs?: Record<string, unknown>;
        asgMemberships?: Record<string, unknown>;
        imports?: { asgMemberships?: Record<string, unknown> };
      };
      const held = new Set([
        ...Object.keys(contract.asgs ?? {}),
        ...Object.keys(contract.asgMemberships ?? {}),
      ]);
      const imported = new Set(
        Object.keys(contract.imports?.asgMemberships ?? {}),
      );
      for (const key of new Set([...keys.keys(), ...held]))
        if ((keys.get(key)?.held ?? false) !== held.has(key))
          keys.set(key, {
            held: held.has(key),
            timedOut: stage.status === "applyTimeout" || imported.has(key),
          });
    }
    for (const [key, { held, timedOut }] of keys)
      if (timedOut) ahead.set(key, held);
  }
  return ahead;
}

/** Network interfaces whose associations in the Terraform state differ from
 * the stage's files. The apply creates or deletes those associations, so the
 * provider writes the network interface although the step does not. */
export function aheadWrites(
  ahead: ReadonlyMap<string, boolean>,
  files: Record<string, string>,
) {
  const held = new Set(
    Object.values(files).flatMap((bytes) =>
      Object.keys(
        (JSON.parse(bytes) as { asgMemberships?: Record<string, unknown> })
          .asgMemberships ?? {},
      ),
    ),
  );
  return new Set(
    [...ahead].flatMap(([key, inState]) => {
      const [nic, asg] = key.split("|");
      return asg !== undefined && nic && held.has(key) !== inState ? [nic] : [];
    }),
  );
}

/** Whether every association or Managed ASG that the write changes is one
 * the Terraform state already holds as the write's target. */
function aheadAsTarget(
  ahead: ReadonlyMap<string, boolean>,
  id: string,
  baseline: ArmBaseline | null,
  target: ArmTarget | null,
) {
  const changes: [string, boolean][] = [];
  if (baseline?.kind === "nic" || target?.kind === "nic") {
    const asgs = (state: ArmBaseline | null) =>
      new Set(
        state?.kind === "nic" ? state.asgs.map((a) => a.toLowerCase()) : [],
      );
    const before = asgs(baseline),
      after = asgs(target);
    for (const asg of new Set([...before, ...after]))
      if (before.has(asg) !== after.has(asg))
        changes.push([id + "|" + asg, after.has(asg)]);
  } else if ((baseline === null) !== (target === null))
    changes.push([id, target !== null]);
  return (
    changes.length > 0 &&
    changes.every(([key, held]) => ahead.get(key) === held)
  );
}

/** Targets of the stage's membership writes. Azure may show them before this
 * step only where a merged step that timed out put them into the Terraform
 * state (ADR 0010). The content Version of a Managed ASG follows with the
 * apply. */
async function memberTargets(db: Db, env: string, stage: Stage) {
  const { rows } = await sql<{
    resource_id: string;
    kind: string;
    target: ArmTarget | null;
  }>`select resource_id,kind,target from arm_resource_write
    where environment_id=${env} and version=${stage.version} and id=any(${stage.write_ids}::text[])`.execute(
    db,
  );
  return new Map(
    rows.flatMap((write) =>
      isMember(write)
        ? [
            [
              write.resource_id.toLowerCase(),
              write.target?.kind === "asg"
                ? {
                    ...write.target,
                    tags: {
                      "nsgfw-managed-by": write.target.tags["nsgfw-managed-by"],
                    },
                  }
                : write.target,
            ] as const,
          ]
        : [],
    ),
  );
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
  const targets = await memberTargets(db, env, stage);
  const ahead = await terraformAhead(db, env, Object.keys(stage.files));
  // What a copied pull request changed on a member that the Deployed state
  // knows is Drift, also where this step writes the same.
  const own = await terraformAhead(db, env, Object.keys(stage.files), true);
  const rewritten = aheadWrites(ahead, stage.files);
  const azure = await handoverReader(db, tenant, armReader);
  const read = async (id: string) => {
    const live = await azure.get(id).catch(() => {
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
    return live;
  };
  // A network interface outside the Deployed membership has no baseline to
  // drift from; nsgfw's files decide what its associations become.
  const known = new Set([...baselines.keys()].map((id) => id.toLowerCase()));
  for (const id of rewritten) {
    if (known.has(id)) continue;
    const refusal = ipv6CopyRefusal(id, await read(id));
    if (refusal) throw new TerraformDrift(refusal);
  }
  for (const pair of stage.member_imports) {
    const refusal = importRefusal(pair, await read(pair.networkInterfaceId));
    if (refusal) throw new TerraformDrift(refusal);
  }
  for (const [id, baseline] of baselines) {
    const live = await read(id);
    const key = id.toLowerCase();
    const target = targets.get(key) ?? null;
    if (
      !armMatches(live, baseline) &&
      !(
        targets.has(key) &&
        armMatches(live, target) &&
        aheadAsTarget(baseline ? own : ahead, key, baseline, target)
      ) &&
      !(checkpoints && acceptedDrift(id, live, checkpoints, accepted))
    )
      throw new TerraformDrift("Drift: " + id);
    if (!armMatches(live, baseline) && accepted.confirmed.has(key)) {
      const attached = attachedRefusal(id, live, baseline, ahead, stage.files);
      if (attached) throw new TerraformDrift(attached);
    }
    const refusal = ipv6UnionRefusal(
      id,
      live,
      baseline,
      targets.has(key) || rewritten.has(key),
    );
    if (refusal) throw new TerraformDrift(refusal);
  }
  // The hand edits an automatic Version restores without a confirmation.
  return unconfirmed.automatic ? unconfirmed.paths : [];
}

/** The hand edits on the base branch that an automatic Version restores without a confirmation. */
async function unconfirmedRestores(
  db: Db,
  tenant: string,
  env: string,
  git: RepositoryReader,
  stage: Pick<Stage, "version" | "files">,
) {
  const edits = await liveContractEdits(
    db,
    tenant,
    env,
    git,
    Object.keys(stage.files),
  );
  if (!edits) return [];
  const unconfirmed = await terraformUnconfirmedEdits(
    db,
    env,
    stage.version,
    edits,
  );
  return unconfirmed.automatic ? unconfirmed.paths : [];
}

async function foreignMerge(
  settings: TerraformSettings,
  git: Pick<RepositoryWriter, "changedFiles">,
  stage: Pick<Stage, "files">,
  observed: PullRequest,
  expectedHead: string | undefined,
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
    select version,position,write_ids,files,pull,status,member_imports,copied,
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
    // The newest Version supersedes only its own writes that a new plan
    // dropped. A member-step barrier is no part of a pull request (issue 221).
    const barriers = (
      await sql<{
        id: string;
      }>`select id from arm_resource_write where environment_id=${env}
        and version=${job.version} and kind=${memberBarrier} and status='pending'`.execute(
        trx,
      )
    ).rows.map((row) => row.id);
    if (barriers.length) {
      const held = new Set(
        (await armWriteWaits(trx, tenant, env, job.version, barriers)).map(
          (wait) => wait.writeId,
        ),
      );
      const done = barriers.filter((id) => !held.has(id));
      if (done.length)
        await confirmMemberBarriers(tenant, env, job.version, done).execute(
          trx,
        );
    }
    const { rows } = await sql<
      PlannedWrite & { status: string; error: string | null }
    >`
      select id,position,terraform_step,resource_id,kind,target,engine_value,member_baseline,dependencies,status,error,due_at<=statement_timestamp() as ready
      from arm_resource_write where environment_id=${env} and version=${job.version} and status<>'superseded' order by position,id
    `.execute(trx);
    // A write held for member steps fails without a stage. Like an ARM
    // Deployment, this one ends once the writes behind it are all that is
    // left, and they fail as "Dependency failed.", which a retry releases.
    const failed = rows.filter((write) => write.status === "failed");
    const blocked = new Set(failed.map((write) => write.id));
    for (let grown = true; grown;) {
      grown = false;
      for (const write of rows)
        if (
          write.status === "pending" &&
          !blocked.has(write.id) &&
          write.dependencies.some(
            (dep) =>
              !dep.peerEnvironment &&
              (dep.version ?? job.version) === job.version &&
              dep.id !== undefined &&
              blocked.has(dep.id),
          )
        ) {
          blocked.add(write.id);
          grown = true;
        }
    }
    const pending = rows.filter(
      (write) =>
        write.status === "pending" &&
        !blocked.has(write.id) &&
        write.kind !== memberBarrier,
    );
    if (!pending.length) {
      if (rows.every((write) => write.status === "confirmed"))
        await sql`update arm_deployment set status='deployed' where environment_id=${env} and version=${job.version}`.execute(
          trx,
        );
      else if (failed[0]) {
        const behind = rows.flatMap((write) =>
          write.status === "pending" && blocked.has(write.id) ? [write.id] : [],
        );
        await sql`update arm_resource_write set status='failed',error='Dependency failed.'
          where environment_id=${env} and version=${job.version} and status='pending' and id=any(${behind}::text[])`.execute(
          trx,
        );
        await sql`update arm_deployment set status='failed',error=${failed[0].error ?? "Terraform write failed."}
          where environment_id=${env} and version=${job.version} and status='running'`.execute(
          trx,
        );
      }
      return;
    }
    const phase = Math.min(
      ...pending.map((write) => write.terraform_step ?? 0),
    );
    const current = pending.filter(
      (write) => (write.terraform_step ?? 0) === phase,
    );
    const byId = new Map(rows.map((write) => [write.id, write]));
    const isolated = (write: PlannedWrite): boolean =>
      write.dependencies.some((dep) => {
        const barrier = dep.id === undefined ? undefined : byId.get(dep.id);
        return (
          !!dep.peerEnvironment ||
          (dep.version !== undefined && dep.version !== job.version) ||
          (barrier?.kind === memberBarrier && isolated(barrier))
        );
      });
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
    const planned = { version: job.version, position };
    let files = await stageFiles(trx, env, settings, planned, selected);
    const imports = await writeImports(trx, env, selected, Object.keys(files));
    if (imports.length)
      files = await stageFiles(
        trx,
        env,
        settings,
        planned,
        selected,
        engineVersion,
        [],
        imports,
      );
    active = {
      ...planned,
      write_ids: selected.map((write) => write.id),
      files,
      pull: null,
      status: "publishing",
      member_imports: imports,
    };
    await sql`insert into terraform_stage(environment_id,version,position,write_ids,files,member_imports)
      values (${env},${active.version},${active.position},${active.write_ids}::text[],${JSON.stringify(active.files)}::jsonb,${JSON.stringify(imports)}::jsonb)`.execute(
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

  const superseded =
    active.copied === true || (active.version < job.version && !batched);
  let pull = active.pull;
  const branch =
    "nsgfw/" +
    env +
    "/v" +
    String(active.version) +
    "/step-" +
    String(active.position);
  // The provider checks before the branch and again before the pull request.
  // Record the restore once, after the last provider request of this step, so
  // the audit lock is not held across them.
  let restored: readonly string[] | undefined;
  let foreignBranch = false;
  if (!pull) {
    const stage = active;
    try {
      pull = await git.publish(settings, {
        branch,
        recoverOnly: superseded,
        // The merge gate reads the files again; the opening records the restore.
        beforeCreate: async () => {
          restored = await precheck(
            trx,
            tenant,
            env,
            settings,
            git,
            stage,
            armReader,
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
        !(error instanceof TerraformMembershipChanged) &&
        !(error instanceof ForeignBranch)
      )
        throw error;
      // Its pull request takes the way of one whose head moved after the
      // publication.
      if (error instanceof ForeignBranch && error.pull) {
        pull = error.pull;
        foreignBranch = true;
      } else {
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
    // A pull request that a rolled-back run opened comes back without
    // beforeCreate, and that run's restore entry rolled back with it.
    if (pull && !restored)
      restored = await unconfirmedRestores(trx, tenant, env, git, stage);
  }
  if (!pull) {
    await auditRestoredHandEdits(
      trx,
      tenant,
      env,
      active.version,
      restored ?? [],
    );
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
  const expectedHead = foreignBranch ? undefined : pull.headSha;
  let observed = await git.pullRequest(settings, pull.number);
  let rejection: string | undefined;
  if (observed.state === "open") {
    const stage = active;
    await releaseRecoveryPull(trx, env, stage);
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
  const foreign =
    (await foreignMerge(settings, git, active, observed, expectedHead)) ??
    (!active.copied && (await mergedInRecovery(trx, env, active, observed))
      ? recoveryMergeFailure
      : undefined);
  rejection = foreign ?? rejection;
  // Nobody waits for the apply of a copied pull request, whenever it merged.
  // The Drift poll shows what it changes and confirmLateStages takes over
  // what it creates.
  const status = foreign
    ? "closed"
    : active.copied && observed.state === "merged"
      ? "applyTimeout"
      : observed.state;
  const receipt = foreign
    ? foreign === recoveryMergeFailure
      ? { ...observed, recoveryMerge: true }
      : observed
    : { ...observed, headSha: expectedHead ?? observed.headSha };
  await auditRestoredHandEdits(
    trx,
    tenant,
    env,
    active.version,
    restored ?? [],
  );
  // opened_at records a charged admission. Keep pure closing PRs out of
  // the window without adding metadata to the observation watcher's receipt.
  const chargeWindow =
    !active.pull && !(active.version === job.version && batchExempt);
  // The apply timeout starts when nsgfw sees the merge and can read Azure,
  // not at the provider's mergedAt, which the receipt keeps.
  await sql`update terraform_stage set pull=${JSON.stringify(receipt)}::jsonb,
    opened_at=case when ${chargeWindow} then coalesce(opened_at,clock_timestamp()) else opened_at end, status=${status}, merged_at=case when ${status} in ('merged','applyTimeout') then clock_timestamp() end
    where environment_id=${env} and version=${active.version} and position=${active.position}`.execute(
    trx,
  );
  if (status !== "closed") return;
  const obsolete = active.copied === true || active.version < job.version;
  const failure = rejection ?? "Terraform pull request was closed.";
  await sql`update arm_resource_write set status=${obsolete ? "superseded" : "failed"}, error=${obsolete ? null : failure}
    where environment_id=${env} and version=${active.version} and id=any(${active.write_ids}::text[])`.execute(
    trx,
  );
  if (!obsolete)
    await sql`update arm_deployment set status='failed',error=${failure}
      where environment_id=${env} and version=${active.version}`.execute(trx);
}
