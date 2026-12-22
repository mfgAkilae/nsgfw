import { storeNetworkRead } from "./network-inventory.js";
import { pollFacts, type PollFacts } from "./inventory-delta.js";
import { reconcileInventory } from "./inventory-adopt.js";
import { memberEvidenceCandidates } from "./member-adopt.js";
import type {
  ArmMemberEvidence,
  NetworkObservation,
} from "@nsgfw/model/inventory";
import { driftFlowPreview } from "./drift-flow-preview.js";
import { recoveryStatus } from "./instance-recovery.js";
import { requestOverwrite } from "./drift-overwrite.js";
import { ruleBaseAsgPairs } from "./external-asg.js";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type { DriftDifference, DriftReport } from "@nsgfw/model/deployments";
import type {
  ArmBaseline,
  ArmTarget,
  Environment,
} from "@nsgfw/model/environments";
import type { Zone } from "@nsgfw/model";
import { committedZonePath, lockAccess, scopeNodes } from "./access.js";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import { publicationLock } from "./deployment-plan.js";
import { environmentCatalog } from "./environments.js";
import {
  armBaseline,
  deployedArmCheckpoint,
  managedDeployedResource,
  writeInflight,
  type DeployedArmCheckpoint,
} from "./deployed-arm-checkpoint.js";
import type { Database } from "./index.js";
import {
  addressZones,
  deletedNic,
  driftZones,
  memberCheckpoint,
  memberDriftBaseline,
  memberOverwriteFlows,
  memberZones,
  nicCheckpoint,
  observedMembers,
  restorable,
  scaleSetMarks,
  touchesPairedAsg,
  unmarkedAsgDrift,
  type MemberDrift,
  type MemberFacts,
} from "./member-drift.js";
import { readableMember } from "./deployment-members.js";
import { scaleSetNic } from "./scale-set.js";
import { targetMembership } from "@nsgfw/engine";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";
import {
  layerTargets,
  saveSecurityLayers,
  type SecurityLayerFacts,
} from "./security-layers.js";

type Db = Kysely<Database>;
type Source = "poll" | "reconcile";
interface Resource {
  id: string;
  kind: ArmTarget["kind"];
  baseline: DeployedArmCheckpoint | null;
  member?: MemberFacts | null;
  active: boolean;
  recent: boolean;
}
type ObservedMembers = ReturnType<typeof observedMembers>;
const memberKind = (kind: string) => kind === "asg" || kind === "nic";
interface Observation {
  resource: Resource;
  differences: DriftDifference[];
  source: Source;
  checkedAt: Date;
}
const schedule = sql`
  (d.polled_through is null or d.polled_through <= clock_timestamp()-make_interval(mins=>e.drift_poll_minutes)) as poll,
  (d.reconciled_through is null or d.reconciled_through <= clock_timestamp()-interval '24 hours') as reconcile
`;
// Initial onboarding seeds a pre-write observation for planning. Legacy
// checkpoint fallback is available only for actual Deployed state.
/** Whether Drift detection watches the deployed_state row s. */
export const watchedDeployedState = sql`${managedDeployedResource} and (
  s.arm_state->>'kind'=s.kind or (
    s.arm_state is null and not (s.value ?| array['importSource','importBaseline'])
    and ((s.kind='subnet' and jsonb_typeof(s.value->'nsgId') in ('string','null'))
      or (s.kind='nsg' and jsonb_typeof(s.value->'inbound')='array'
        and jsonb_typeof(s.value->'outbound')='array'))
    and not exists (
      select from rule_base_value z join arm_deployment a
        on a.environment_id=s.environment_id and a.version=z.first_version
      where z.kind='zone' and z.value->>'environmentId'=s.environment_id::text
        and lower(z.value->>(case s.kind when 'subnet' then 'subnetId' else 'managedNsgId' end))=lower(s.resource_id)
        and a.status<>'deployed'
        and not exists(select from rule_base_value p where p.kind='zone'
          and p.id=z.id and p.first_version<z.first_version)
        and not exists(select from arm_resource_write w where w.environment_id=s.environment_id
          and lower(w.resource_id)=lower(s.resource_id) and w.status='confirmed')
    )
  )
)`;

// Drift row d still describes the current Deployed state of its resource.
// A new Managed ASG in the VNet only widens a membership checkpoint. A
// Managed ASG without a Deployed row has no checkpoint (null), so its Drift
// row does not match either.
const driftCheckpointMatches = sql`((d.kind in ('nsg','subnet') and exists(select from deployed_state s where s.environment_id=d.environment_id
      and s.kind=d.kind and lower(s.resource_id)=d.resource_id and ${deployedArmCheckpoint}=d.baseline and ${watchedDeployedState}))
    or (d.kind in ('asg','nic') and coalesce(${memberDriftBaseline}-'managed'=d.baseline-'managed',false)))`;
const withoutManaged = (checkpoint: unknown) =>
  checkpoint && typeof checkpoint === "object"
    ? Object.fromEntries(
        Object.entries(checkpoint).filter(([name]) => name !== "managed"),
      )
    : checkpoint;

export async function dueDriftChecks(db: Db, tenant: string) {
  return (
    await sql<{ id: string; tenant_id: string }>`
    select id,tenant_id from (
      select e.id,e.tenant_id, ${schedule}
      from environment e left join drift_check d on d.environment_id=e.id
      where e.tenant_id=${tenant}
    ) due where poll or reconcile order by id
  `.execute(db)
  ).rows;
}

async function zones(db: Db, tenant: string, env?: string) {
  return (
    await sql<{ value: Zone }>`
    select z.value from rule_base_value z
    join environment e on e.id::text=z.value->>'environmentId'
    where z.kind='zone' and z.end_version is null and e.tenant_id=${tenant}
      ${env ? sql`and e.id=${env}` : sql``}
  `.execute(db)
  ).rows.map((row) => row.value);
}

// Kept for the NSG and subnet lookups of the flow preview.
function resourceZones(current: Zone[]) {
  const byResource = new Map<string, Zone[]>();
  for (const zone of current)
    for (const id of [zone.managedNsgId, zone.subnetId]) {
      const key = id.toLowerCase();
      const list = byResource.get(key);
      if (list) list.push(zone);
      else byResource.set(key, [zone]);
    }
  return byResource;
}

/** The network interfaces the newest Version pins into a Managed ASG, with
 * the IPv4 addresses it pins for them. */
async function pinnedNics(db: Db, tenant: string) {
  const {
    rows: [head],
  } = await sql<{ version: number | null }>`select max(c.number) as version
    from version_commit c join change_set s on s.id=c.set_id where s.tenant_id=${tenant}`.execute(
    db,
  );
  if (head?.version == null) return new Map<string, readonly string[]>();
  const addresses = (
    await versionEntities(db, head.version, await ruleBaseIntervals(db))
      .where("kind", "=", "address")
      .where(sql<boolean>`value->>'kind'='managedAsg'`)
      .execute()
  ).flatMap((v) => (v.kind === "address" ? [v.value] : []));
  return new Map(
    targetMembership(addresses, { subnets: [] }).members.map((m) => [
      m.nicId.toLowerCase(),
      m.ips,
    ]),
  );
}

async function watchList(
  db: Db,
  tenant: string,
  env: string,
  since: Date,
  terraform: boolean,
  inventory?: { members: ObservedMembers; asgs: ReadonlySet<string> },
) {
  // PostgreSQL checks grants when it plans, and an ARM worker role may hold
  // none on terraform_stage.
  const inflight = terraform ? writeInflight("a") : sql`a.status='inflight'`;
  // An open finding is read in every poll: an Overwrite needs a check that is
  // newer than the last request (ADR 0026).
  const confirmed = await sql<Resource>`
    with writes as (
      select lower(resource_id) as id, bool_or(${inflight}) as active,
        bool_or(status='uncertain' or retry_started_at>=${since} or confirmed_at>=${since}) as recent
      from arm_resource_write a where environment_id=${env}
        and (status in ('inflight','uncertain') or retry_started_at>=${since} or confirmed_at>=${since})
      group by lower(resource_id)
    )
    select lower(s.resource_id) as id,s.kind,${deployedArmCheckpoint} as baseline,
      coalesce(w.active,false) as active,coalesce(w.recent,false) or exists(select from resource_drift d
        where d.environment_id=s.environment_id and d.kind=s.kind and d.resource_id=lower(s.resource_id)) as recent
    from deployed_state s left join writes w on w.id=lower(s.resource_id)
    where s.environment_id=${env} and ${watchedDeployedState}
  `.execute(db);
  // Managed ASGs and memberships the tool confirmed, network interfaces with
  // open membership Drift, and those the inventory shows in a Managed ASG.
  // A pending membership Overwrite is in its member steps.
  const listed = [...(inventory?.members ?? [])];
  const members = await sql<Resource & { drifted: boolean }>`
    with writes as (
      select lower(resource_id) as id, bool_or(${inflight} or (status='pending' and id like 'overwrite/%')) as active,
        bool_or(status='uncertain' or retry_started_at>=${since} or confirmed_at>=${since}) as recent
      from arm_resource_write a where environment_id=${env}
        and (status in ('inflight','uncertain') or (status='pending' and id like 'overwrite/%') or retry_started_at>=${since} or confirmed_at>=${since})
      group by lower(resource_id)
    ), rows as (
      select lower(m.resource_id) id,m.kind,${memberCheckpoint} baseline,m.value member from deployed_member m where m.environment_id=${env} and ${readableMember("m")}
      union all select d.resource_id,d.kind,${nicCheckpoint(sql`d.environment_id`, sql`null::jsonb`, sql`d.member->>'vnetId'`)},d.member from resource_drift d
        where d.environment_id=${env} and d.kind='nic' and not exists(select from deployed_member m
          where m.environment_id=d.environment_id and m.kind='nic' and lower(m.resource_id)=d.resource_id)
      union all select x.id,'nic',${nicCheckpoint(sql`${env}::uuid`, sql`null::jsonb`, sql`x.vnet`)},null
        from unnest(${listed.map(([id]) => id)}::text[],${listed.map(([, entry]) => ("vnetId" in entry.member ? entry.member.vnetId : ""))}::text[]) x(id,vnet)
        where not exists(select from deployed_member m where m.environment_id=${env} and m.kind='nic' and lower(m.resource_id)=x.id)
          and not exists(select from resource_drift d where d.environment_id=${env} and d.kind='nic' and d.resource_id=x.id)
    )
    select r.id,r.kind,r.baseline,r.member,coalesce(w.active,false) active,coalesce(w.recent,false) recent,
      exists(select from resource_drift d where d.environment_id=${env} and d.kind=r.kind and d.resource_id=r.id) drifted
    from rows r left join writes w on w.id=r.id order by r.id
  `.execute(db);
  const current = await zones(db, tenant, env);
  const resources = new Map(confirmed.rows.map((r) => [r.id, r]));
  for (const { drifted, ...row } of members.rows) {
    if (drifted) row.recent = true;
    if (inventory) {
      const observed = inventory.members.get(row.id);
      row.member ??= observed?.member ?? null;
      // The inventory read shows a difference or may show a repair; the GET decides.
      const deployed =
        row.baseline?.kind === "nic"
          ? row.baseline.asgs.map((a) => a.toLowerCase()).sort()
          : [];
      if (
        (row.kind === "nic" &&
          (!isDeepStrictEqual(observed?.asgs ?? [], deployed) ||
            !!observed?.ipv6.length)) ||
        (row.kind === "asg" && !inventory.asgs.has(row.id))
      )
        row.recent = true;
    }
    // The row an earlier release seeded lacks the marks.
    if (row.member && "nicId" in row.member && scaleSetNic(row.id))
      row.member = { ...row.member, ...scaleSetMarks };
    resources.set(row.id, row);
  }
  for (const zone of current)
    for (const [kind, raw] of [
      ["subnet", zone.subnetId],
      ["nsg", zone.managedNsgId],
    ] as const) {
      const id = raw.toLowerCase();
      if (!resources.has(id))
        resources.set(id, {
          id,
          kind,
          baseline: null,
          active: false,
          recent: false,
        });
    }
  return { current, resources };
}

export interface DriftReader {
  inventory?(subscriptions: readonly string[]): Promise<NetworkObservation>;
  /** ARM GETs: what Azure proves about the given members and ASGs. */
  memberEvidence?(ids: readonly string[]): Promise<ArmMemberEvidence>;
  authorizeMembership(environment: Environment): Promise<void>;
  authorize(environment: Environment): Promise<void>;
  changes(
    subscriptions: readonly string[],
    since: Date,
    until: Date,
  ): Promise<ReadonlySet<string>>;
  observe(id: string, target: ArmBaseline | null): Promise<DriftDifference[]>;
  securityLayers(
    subscriptions: readonly string[],
    targets: ReturnType<typeof layerTargets>,
  ): Promise<SecurityLayerFacts>;
}

export async function runDriftCheck(
  db: Db,
  tenant: string,
  env: string,
  reader: DriftReader,
) {
  await db.connection().execute(async (conn) => {
    const claimed = await sql<{
      held: boolean;
    }>`select pg_try_advisory_lock(76,hashtext(id::text)) held
      from environment where id=${env} and tenant_id=${tenant}`.execute(conn);
    if (!claimed.rows[0]?.held) return;
    try {
      await checkEnvironment(conn, tenant, env, reader);
    } finally {
      await sql`select pg_advisory_unlock(76,hashtext(${env}::text))`.execute(
        conn,
      );
    }
  });
}

async function checkEnvironment(
  db: Db,
  tenant: string,
  env: string,
  reader: DriftReader,
) {
  const [entry] = await environmentCatalog(db, tenant, env);
  if (!entry) return;
  const timing = await sql<{
    now: Date;
    cursor: Date | null;
    poll: boolean;
    reconcile: boolean;
  }>`
    select clock_timestamp() as now,d.polled_through as cursor,${schedule}
    from environment e left join drift_check d on d.environment_id=e.id
    where e.id=${env}
  `.execute(db);
  const time = timing.rows[0];
  if (!time || (!time.poll && !time.reconcile)) return;
  const { environment } = entry;
  const subs = environment.subscriptionIds;
  // Overlap covers delayed ARG ingestion. Full reconcile catches older omissions.
  const since = new Date(
    Math.max(
      (time.cursor ?? time.now).getTime() - 15 * 60_000,
      time.now.getTime() - 13 * 24 * 60 * 60_000,
    ),
  );
  let layerFacts: SecurityLayerFacts | undefined;
  const observations: Observation[] = [];
  let membershipVerified = false;
  let authorized = false;
  let changes: ReadonlySet<string> | undefined;
  let readsComplete = true;
  try {
    if (environment.check.inventory !== "verified")
      throw new Error("Unverified Environment.");
    await reader.authorizeMembership(environment);
    membershipVerified = true;
    await reader.authorize(environment);
    authorized = true;
  } catch {
    readsComplete = false;
  }
  let inventory: PollFacts | undefined;
  let network: NetworkObservation | undefined;
  if (authorized && reader.inventory) {
    try {
      network = await reader.inventory(subs);
      const evidence = reader.memberEvidence
        ? await reader.memberEvidence(
            await memberEvidenceCandidates(db, env, network, subs),
          )
        : undefined;
      inventory = pollFacts(network, subs, evidence);
    } catch {
      /* Incomplete inventory cannot establish resource absence. */
    }
  }
  const managedAsgs = new Set(
    (
      await sql<{
        id: string;
      }>`select lower(resource_id) id from deployed_member where environment_id=${env} and kind='asg'`.execute(
        db,
      )
    ).rows.map((r) => r.id),
  );
  const memberInventory =
    network?.externalAsgs && inventory
      ? {
          members: observedMembers(network, managedAsgs, env),
          asgs: new Set(network.externalAsgs.map((a) => a.id.toLowerCase())),
        }
      : undefined;
  const terraform = environment.deploymentMode === "Terraform";
  const { current: watchedZones, resources } = await watchList(
    db,
    tenant,
    env,
    since,
    terraform,
    memberInventory,
  );
  const targets = layerTargets(watchedZones, subs);
  if (authorized && time.poll) {
    try {
      changes = await reader.changes(subs, since, time.now);
    } catch {
      // Association and daily GETs remain available if Resource Graph is down.
    }
  }
  if (membershipVerified && targets.avnm.length) {
    try {
      layerFacts = await reader.securityLayers(subs, targets);
    } catch {
      // Security layer availability is independent of Managed NSG Drift.
    }
  }
  if (authorized) {
    const allowed = new Set(subs.map((id) => id.toLowerCase()));
    for (const resource of resources.values()) {
      if (
        !time.reconcile &&
        resource.kind !== "subnet" &&
        !resource.recent &&
        !changes?.has(resource.id)
      )
        continue;
      try {
        if (!allowed.has(resource.id.split("/")[2] ?? ""))
          throw new Error("Resource outside the verified Environment.");
        const differences = await reader.observe(
          resource.id,
          armBaseline(resource.baseline),
        );
        if (resource.baseline && !resource.active)
          observations.push({
            resource,
            differences,
            source: time.reconcile ? "reconcile" : "poll",
            checkedAt: new Date(),
          });
      } catch {
        readsComplete = false;
      }
    }
  }

  const automaticCandidates: { resourceId: string; checkedAt: string }[] = [];
  await auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    await publicationLock.execute(trx);
    const [latest] = await environmentCatalog(trx, tenant, env);
    if (
      !latest ||
      latest.revision !== entry.revision ||
      latest.environment.check.inventory !== environment.check.inventory ||
      !isDeepStrictEqual(latest.environment.subscriptionIds, subs)
    )
      return;
    if (inventory && network) {
      await storeNetworkRead(trx, env, entry.revision, network, record);
      await reconcileInventory(
        trx,
        tenant,
        env,
        entry.revision,
        inventory,
        record,
      );
    } else if (reader.inventory) {
      await sql`update inventory_poll set available=false where environment_id=${env} and available`.execute(
        trx,
      );
    }
    const current = await watchList(
      trx,
      tenant,
      env,
      since,
      terraform,
      memberInventory,
    );
    const latestTargets = layerTargets(current.current, subs);
    const currentVnets = new Set(latestTargets.avnm);
    const currentSubnets = new Set(latestTargets.nic);
    await saveSecurityLayers(
      trx,
      env,
      entry.revision,
      time.now,
      {
        avnm: targets.avnm.filter((id) => currentVnets.has(id)),
        nic: targets.nic.filter((id) => currentSubnets.has(id)),
      },
      layerFacts,
    );
    const prior = await sql<{
      resource_id: string;
      baseline: DeployedArmCheckpoint;
      differences: DriftDifference[];
    }>`
      select resource_id,baseline,differences from resource_drift where environment_id=${env}
    `.execute(trx);
    const priorByResource = new Map(
      prior.rows.map((entry) => [entry.resource_id, entry]),
    );
    let pinned: Map<string, readonly string[]> | undefined;
    for (const observation of observations) {
      const { resource, source, checkedAt } = observation;
      let { differences } = observation;
      const { id, kind, baseline: expected } = resource;
      const now = current.resources.get(id);
      if (!now || now.active || !isDeepStrictEqual(now.baseline, expected))
        continue;
      const key = sql`environment_id=${env} and kind=${kind} and resource_id=${id}`;
      let member = memberKind(kind) ? (now.member ?? null) : null;
      const previous = priorByResource.get(id);
      // A network interface that moved keeps the addresses of its last write
      // in its Deployed row; its Zones follow those the newest Version pins.
      if (
        kind === "nic" &&
        member &&
        "ips" in member &&
        (differences.length || previous)
      ) {
        pinned ??= await pinnedNics(trx, tenant);
        const ips = pinned.get(id);
        if (ips) member = { ...member, ips: [...ips] };
      }
      // A deleted network interface is Drift only while the newest Version
      // still pins it; the adoption of member changes resolves that (#123).
      // Otherwise its row keeps no Managed ASG, like after a last leave.
      if (kind === "nic" && deletedNic({ differences })) {
        pinned ??= await pinnedNics(trx, tenant);
        if (!pinned.has(id)) {
          differences = [];
          await sql`update deployed_member set value=jsonb_set(value,'{asgs}','[]'::jsonb),arm_state=jsonb_set(arm_state,'{asgs}','[]'::jsonb),
            confirmed_at=clock_timestamp() where environment_id=${env} and kind='nic' and lower(resource_id)=${id} and arm_state->'asgs'<>'[]'::jsonb`.execute(
            trx,
          );
        }
      }
      const changed =
        !isDeepStrictEqual(
          withoutManaged(previous?.baseline),
          withoutManaged(expected),
        ) || !isDeepStrictEqual(previous?.differences, differences);
      if (differences.length)
        await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source,member)
          values(${env},${kind},${id},${JSON.stringify(expected)}::jsonb,${JSON.stringify(differences)}::jsonb,${checkedAt},${checkedAt},${source},${member && JSON.stringify(member)}::jsonb)
          on conflict(environment_id,kind,resource_id) do update set
            baseline=excluded.baseline,differences=excluded.differences,member=excluded.member,
            detected_at=case when resource_drift.baseline-'managed'=excluded.baseline-'managed' then resource_drift.detected_at else excluded.detected_at end,
            checked_at=excluded.checked_at,source=excluded.source`.execute(trx);
      else if (previous) {
        // Start peer Settle at the matching GET, including repairs outside the Overwrite queue.
        await sql`with cleared as (delete from resource_drift where ${key} returning environment_id,kind,resource_id)
          update deployed_state s set confirmed_at=clock_timestamp() from cleared c where
          (s.environment_id,s.kind,lower(s.resource_id))=(c.environment_id,c.kind,c.resource_id)
          and ${deployedArmCheckpoint}=${JSON.stringify(expected)}::jsonb`.execute(
          trx,
        );
        if (memberKind(kind))
          await sql`update deployed_member m set confirmed_at=clock_timestamp() where m.environment_id=${env}
            and m.kind=${kind} and lower(m.resource_id)=${id} and ${memberCheckpoint}=${JSON.stringify(expected)}::jsonb`.execute(
            trx,
          );
      }
      if (
        entry.environment.automaticOverwrite &&
        differences.length &&
        ((kind === "subnet" &&
          differences.every((d) => d.field === "networkSecurityGroup")) ||
          (kind === "nsg" &&
            differences.every(
              (d) => d.field.startsWith("tags/") && d.azure === "null",
            )))
      )
        automaticCandidates.push({
          resourceId: id,
          checkedAt: checkedAt.toISOString(),
        });
      if ((differences.length && changed) || (!differences.length && previous))
        record({
          tenantId: tenant,
          actorId: "nsgfw",
          actor: "nsgfw",
          kind: "automatic",
          action: "resourceDrift",
          subject: id,
          reason: differences.length
            ? "Provider readback differs from Deployed state."
            : "Provider readback matches Deployed state.",
          result: differences.length ? "detected" : "cleared",
          scopes: [
            "environment:" + env,
            ...zoneScopes(
              driftZones(current.current, {
                environmentId: env,
                resourceId: id,
                kind,
                member,
              }),
            ),
          ],
        });
    }
    // Remove observations for confirmed removals or replaced baselines.
    await sql`delete from resource_drift d where d.environment_id=${env} and not ${driftCheckpointMatches}`.execute(
      trx,
    );
    const stable = isDeepStrictEqual(current.resources, resources);
    const polled = readsComplete && stable && changes !== undefined;
    const reconciled =
      readsComplete &&
      time.reconcile &&
      stable &&
      ![...current.resources.values()].some(
        (resource) => resource.active && resource.baseline,
      );
    await sql`insert into drift_check(environment_id,attempted_at,polled_through,reconciled_through,unavailable)
      values(${env},${time.now},${polled ? time.now : null},${reconciled ? time.now : null},
        ${!readsComplete || (time.poll && changes === undefined)})
      on conflict(environment_id) do update set attempted_at=excluded.attempted_at,
        polled_through=coalesce(excluded.polled_through,drift_check.polled_through),
        reconciled_through=coalesce(excluded.reconciled_through,drift_check.reconciled_through),
        unavailable=excluded.unavailable`.execute(trx);
  });
  for (const selected of automaticCandidates)
    await requestOverwrite(db, tenant, null, {
      environmentId: env,
      ...selected,
    });
}

const activeDrift = sql`${driftCheckpointMatches}
      and not exists(select from arm_resource_write w where w.environment_id=d.environment_id
        and lower(w.resource_id)=d.resource_id and ${writeInflight("w")})`;

export async function driftAlertsFor(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  if (!hasRole(grants, "approver")) return [];
  const rows = (
    await sql<{
      environmentId: string;
      resourceId: string;
      kind: string;
      member: MemberFacts | null;
    }>`
    select d.environment_id as "environmentId",d.resource_id as "resourceId",d.kind,d.member from resource_drift d
    join environment e on e.id=d.environment_id where e.tenant_id=${tenant} and ${activeDrift}
    order by d.detected_at desc,d.environment_id,d.resource_id`.execute(db)
  ).rows;
  if (!rows.length) return [];
  const nodes = await scopeNodes(db, tenant);
  const current = await zones(db, tenant);
  return rows
    .filter(
      (row) =>
        hasRole(grants, "approver", [
          "environment:" + row.environmentId,
          "instance",
        ]) ||
        driftZones(current, row).some((z) =>
          hasRole(grants, "approver", committedZonePath(nodes, z)),
        ),
    )
    .map(({ environmentId, resourceId }) => ({ environmentId, resourceId }));
}

/** The flows the Overwrite of a VNet's membership Drift opens or closes. */
async function memberFlowText(
  db: Db,
  tenant: string,
  env: string,
  drifts: readonly MemberDrift[],
) {
  const {
    rows: [job],
  } = await sql<{
    version: number;
  }>`select version from arm_deployment where environment_id=${env} order by version desc limit 1`.execute(
    db,
  );
  if (!job) return;
  try {
    const changes = await memberOverwriteFlows(
      db,
      tenant,
      env,
      job.version,
      drifts,
    );
    return changes?.map(({ opens, direction, witness: w }) => ({
      opens,
      source: w.source,
      destination: w.destination,
      flow:
        direction +
        " " +
        w.protocol +
        " " +
        w.source +
        ":" +
        String(w.sourcePort) +
        " → " +
        w.destination +
        ":" +
        String(w.destinationPort),
    }));
  } catch {
    return;
  }
}

export async function driftReport(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
): Promise<DriftReport> {
  const nodes = await scopeNodes(db, tenant);
  const current = await zones(db, tenant);
  const byResource = resourceZones(current);
  const visibleZones = new Set(
    current
      .filter((zone) =>
        hasRole(grants, "viewer", committedZonePath(nodes, zone)),
      )
      .map((zone) => zone.id),
  );
  const visibleEnvironments = new Set(
    current.filter((z) => visibleZones.has(z.id)).map((z) => z.environmentId),
  );
  const canReadEnvironment = (env: string) =>
    hasRole(grants, "viewer", ["environment:" + env, "instance"]);
  const unavailable = (
    await sql<DriftReport["unavailable"][number]>`
    select e.id as "environmentId",e.name as "environmentName"
    from drift_check c join environment e on e.id=c.environment_id
    where e.tenant_id=${tenant} and c.unavailable order by e.name,e.id
  `.execute(db)
  ).rows.filter(
    (e) =>
      canReadEnvironment(e.environmentId) ||
      visibleEnvironments.has(e.environmentId),
  );
  const rows = (
    await sql<
      Omit<DriftReport["resources"][number], "zones"> & {
        member: MemberFacts | null;
        unmarked: boolean;
      }
    >`
    select e.id as "environmentId",e.name as "environmentName",d.resource_id as "resourceId",d.kind,
      e.deployment_mode as "deploymentMode",to_jsonb(d.detected_at)#>>'{}' as "detectedAt",to_jsonb(d.checked_at)#>>'{}' as "checkedAt",d.source,d.differences,d.member,
      ${unmarkedAsgDrift} unmarked
    from resource_drift d join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} and ${activeDrift}
    order by d.detected_at desc,d.environment_id,d.resource_id
  `.execute(db)
  ).rows;
  const baselines = new Map(
    (
      await sql<{
        id: string;
        baseline: MemberDrift["baseline"];
      }>`select d.environment_id||'|'||d.resource_id id,d.baseline from resource_drift d join environment e on e.id=d.environment_id
        where e.tenant_id=${tenant} and d.kind='nic' and ${activeDrift}`.execute(
        db,
      )
    ).rows.map((r) => [r.id, r.baseline]),
  );
  // A membership Overwrite restores every network interface with membership
  // Drift in the VNet (ADR 0024), so it needs the editor Role in all their Zones.
  const groups = new Map<string, MemberDrift[]>();
  const groupOf = (row: (typeof rows)[number]) =>
    row.kind === "nic" && row.member?.vnetId
      ? row.environmentId + "|" + row.member.vnetId.toLowerCase()
      : null;
  for (const row of rows) {
    const group = groupOf(row);
    const baseline = baselines.get(row.environmentId + "|" + row.resourceId);
    if (group && baseline)
      groups.set(group, [...(groups.get(group) ?? []), { ...row, baseline }]);
  }
  const editor = (zones: readonly Zone[]) =>
    zones.length > 0 &&
    zones.every((z) => hasRole(grants, "editor", committedZonePath(nodes, z)));
  const paired = rows.some((r) => memberKind(r.kind))
    ? new Set((await ruleBaseAsgPairs(db)).map((p) => p.asgId))
    : new Set<string>();
  const resources = rows.flatMap(({ member, unmarked, ...row }) => {
    const owners = driftZones(current, { ...row, member });
    const scoped = owners.filter((zone) => visibleZones.has(zone.id));
    const group = groupOf({ ...row, member, unmarked });
    const restored = (group ? (groups.get(group) ?? []) : []).filter(
      restorable,
    );
    // A private endpoint or scale-set member, a deleted network interface and
    // a Managed ASG adopted in place without marker have no Overwrite (ADR
    // 0006): the tool cannot write them.
    const overwritable =
      !memberKind(row.kind) ||
      (!(member && "privateEndpoint" in member) &&
        !(row.kind === "nic" && deletedNic(row)) &&
        !unmarked);
    // Someone else marked it before the tool did.
    const handover =
      unmarked &&
      row.differences.some(
        (d) =>
          d.field === "tags/nsgfw-managed-by" &&
          typeof JSON.parse(d.azure) === "string",
      );
    // An External ASG object references a Managed ASG the Overwrite writes.
    const asgPair =
      paired.size > 0 &&
      memberKind(row.kind) &&
      (touchesPairedAsg(row, paired) ||
        restored.some((m) => touchesPairedAsg(m, paired)));
    const canResolve =
      overwritable &&
      !asgPair &&
      editor(owners) &&
      restored.every((m) =>
        editor(memberZones(current, row.environmentId, m.member)),
      );
    return scoped.length || canReadEnvironment(row.environmentId)
      ? [
          {
            ...row,
            canResolve,
            zones: scoped.map((zone) => zone.name),
            ...(row.kind === "nic" &&
              deletedNic(row) && { deleted: true as const }),
            ...(member && "scaleSet" in member && { scaleSet: true as const }),
            ...(handover && { handover: true as const }),
            ...(asgPair && { asgPair: true as const }),
            ...(row.kind === "nic" &&
              overwritable && {
                overwrites: restored.map((m) => m.resourceId).sort(),
              }),
          },
        ]
      : [];
  });
  const flows = new Map<string, Awaited<ReturnType<typeof memberFlowText>>>();
  for (const item of resources) {
    if (
      item.kind !== "nic" ||
      !item.canResolve ||
      !item.overwrites ||
      unavailable.some((e) => e.environmentId === item.environmentId)
    )
      continue;
    const row = rows.find(
      (r) =>
        r.environmentId === item.environmentId &&
        r.resourceId === item.resourceId,
    );
    const group = row && groupOf(row);
    if (!group) continue;
    if (!flows.has(group))
      flows.set(
        group,
        await memberFlowText(
          db,
          tenant,
          item.environmentId,
          groups.get(group) ?? [],
        ),
      );
    const all = flows.get(group);
    // Scope projection: a flow to a Zone outside the person's view hides the
    // comparison rather than leaving out a flow.
    const local = current.filter((z) => z.environmentId === item.environmentId);
    const hidden = (ip: string) => {
      const owners = addressZones(local, ip);
      return owners.length > 0 && !owners.some((z) => visibleZones.has(z.id));
    };
    if (
      all &&
      (canReadEnvironment(item.environmentId) ||
        !all.some((f) => hidden(f.source) || hidden(f.destination)))
    )
      item.flowPreview = all.map(({ opens, flow }) => ({ opens, flow }));
  }
  for (const item of resources) {
    if (
      memberKind(item.kind) ||
      !item.canResolve ||
      !canReadEnvironment(item.environmentId) ||
      unavailable.some((e) => e.environmentId === item.environmentId)
    )
      continue;
    const owners = (byResource.get(item.resourceId) ?? []).filter(
      (z) => z.environmentId === item.environmentId,
    );
    const zone = owners[0];
    if (owners.length !== 1 || !zone) continue;
    const {
      rows: [facts],
    } = await sql<{
      checkpoint: DeployedArmCheckpoint;
      network: import("@nsgfw/model/inventory").NetworkObservation | null;
      binding: { nsgId: string | null; prefixes: string[] } | null;
      prefixes: string[] | null;
    }>`select d.baseline checkpoint,n.snapshot network,s.facts->'binding' binding,
      (select subnet->'prefixes' from version_translation t,lateral jsonb_array_elements(t.inventory->'subnets') subnet
        where t.version=coalesce((select max(number) from version_commit),0) and lower(subnet->>'id')=lower(${zone.subnetId})) prefixes
      from resource_drift d
      join environment e on e.id=d.environment_id
      join network_observation n on n.environment_id=e.id and n.complete
        and n.next_read_at>now() and n.observed_at>now()-interval '24 hours'
      join security_layer_read s on s.environment_id=e.id and s.environment_revision=e.revision
        and s.layer='nic' and s.resource_id=lower(${zone.subnetId})
        and s.complete and s.facts->>'evidence'='arm' and s.observed_at>now()-interval '24 hours'
      where d.environment_id=${item.environmentId} and d.resource_id=${item.resourceId}
        and d.checked_at=${item.checkedAt}::timestamptz and d.checked_at>now()-interval '24 hours'`.execute(
      db,
    );
    if (facts) {
      const preview = driftFlowPreview(
        { ...zone, prefixes: facts.prefixes ?? zone.prefixes },
        item.resourceId,
        facts.network,
        facts.binding,
        armBaseline(facts.checkpoint),
        item.differences,
      );
      if (preview) item.flowPreview = preview;
    }
  }
  if (!resources.length) return { unavailable, resources };
  const recovery = await recoveryStatus(db);
  return {
    unavailable,
    resources,
    ...(recovery.since && { recoverySince: recovery.since }),
    overwriteMode:
      !recovery.checkComplete || recovery.identityDecisionRequired
        ? "held"
        : recovery.mode === "recovery"
          ? "recovery"
          : "normal",
  };
}
