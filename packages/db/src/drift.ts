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
  type DeployedArmCheckpoint,
} from "./deployed-arm-checkpoint.js";
import type { Database } from "./index.js";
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
  active: boolean;
  recent: boolean;
}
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
const baseline = sql`${managedDeployedResource} and (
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

async function watchList(db: Db, tenant: string, env: string, since: Date) {
  const confirmed = await sql<Resource>`
    with writes as (
      select lower(resource_id) as id, bool_or(status='inflight') as active,
        bool_or(status='uncertain' or retry_started_at>=${since} or confirmed_at>=${since}) as recent
      from arm_resource_write where environment_id=${env}
        and (status in ('inflight','uncertain') or retry_started_at>=${since} or confirmed_at>=${since})
      group by lower(resource_id)
    )
    select lower(s.resource_id) as id,s.kind,${deployedArmCheckpoint} as baseline,
      coalesce(w.active,false) as active,coalesce(w.recent,false) as recent
    from deployed_state s left join writes w on w.id=lower(s.resource_id)
    where s.environment_id=${env} and ${baseline}
  `.execute(db);
  const current = await zones(db, tenant, env);
  const resources = new Map(confirmed.rows.map((r) => [r.id, r]));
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
  const { current: watchedZones, resources } = await watchList(
    db,
    tenant,
    env,
    since,
  );
  const targets = layerTargets(watchedZones, subs);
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
    const current = await watchList(trx, tenant, env, since);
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
    const resourceScopes = resourceZones(current.current);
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
    for (const { resource, differences, source, checkedAt } of observations) {
      const { id, kind, baseline: expected } = resource;
      const now = current.resources.get(id);
      if (!now || now.active || !isDeepStrictEqual(now.baseline, expected))
        continue;
      const key = sql`environment_id=${env} and kind=${kind} and resource_id=${id}`;
      const previous = priorByResource.get(id);
      const changed =
        !isDeepStrictEqual(previous?.baseline, expected) ||
        !isDeepStrictEqual(previous?.differences, differences);
      if (differences.length)
        await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
          values(${env},${kind},${id},${JSON.stringify(expected)}::jsonb,${JSON.stringify(differences)}::jsonb,${checkedAt},${checkedAt},${source})
          on conflict(environment_id,kind,resource_id) do update set
            baseline=excluded.baseline,differences=excluded.differences,
            detected_at=case when resource_drift.baseline=excluded.baseline then resource_drift.detected_at else excluded.detected_at end,
            checked_at=excluded.checked_at,source=excluded.source`.execute(trx);
      else if (previous) {
        // Start peer Settle at the matching GET, including repairs outside the Overwrite queue.
        await sql`with cleared as (delete from resource_drift where ${key} returning environment_id,kind,resource_id)
          update deployed_state s set confirmed_at=clock_timestamp() from cleared c where
          (s.environment_id,s.kind,lower(s.resource_id))=(c.environment_id,c.kind,c.resource_id)
          and ${deployedArmCheckpoint}=${JSON.stringify(expected)}::jsonb`.execute(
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
            ...zoneScopes(resourceScopes.get(id) ?? []),
          ],
        });
    }
    // Remove observations for confirmed removals or replaced baselines.
    await sql`delete from resource_drift d where d.environment_id=${env}
      and not exists (select from deployed_state s where s.environment_id=d.environment_id
        and s.kind=d.kind and lower(s.resource_id)=d.resource_id and ${deployedArmCheckpoint}=d.baseline and ${baseline})`.execute(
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

const activeDrift = sql`exists(select from deployed_state s where s.environment_id=d.environment_id
      and s.kind=d.kind and lower(s.resource_id)=d.resource_id and ${deployedArmCheckpoint}=d.baseline and ${baseline})
      and not exists(select from arm_resource_write w where w.environment_id=d.environment_id
        and lower(w.resource_id)=d.resource_id and w.status='inflight')`;

export async function driftAlertsFor(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
) {
  if (!hasRole(grants, "approver")) return [];
  const rows = (
    await sql<{ environmentId: string; resourceId: string }>`
    select d.environment_id as "environmentId",d.resource_id as "resourceId" from resource_drift d
    join environment e on e.id=d.environment_id where e.tenant_id=${tenant} and ${activeDrift}
    order by d.detected_at desc,d.environment_id,d.resource_id`.execute(db)
  ).rows;
  if (!rows.length) return [];
  const nodes = await scopeNodes(db, tenant);
  const byResource = resourceZones(await zones(db, tenant));
  return rows.filter(
    (row) =>
      hasRole(grants, "approver", [
        "environment:" + row.environmentId,
        "instance",
      ]) ||
      byResource
        .get(row.resourceId)
        ?.some(
          (z) =>
            z.environmentId === row.environmentId &&
            hasRole(grants, "approver", committedZonePath(nodes, z)),
        ),
  );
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
    await sql<Omit<DriftReport["resources"][number], "zones">>`
    select e.id as "environmentId",e.name as "environmentName",d.resource_id as "resourceId",d.kind,
      e.deployment_mode as "deploymentMode",to_jsonb(d.detected_at)#>>'{}' as "detectedAt",to_jsonb(d.checked_at)#>>'{}' as "checkedAt",d.source,d.differences
    from resource_drift d join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} and ${activeDrift}
    order by d.detected_at desc,d.environment_id,d.resource_id
  `.execute(db)
  ).rows;
  const resources = rows.flatMap((row) => {
    const scoped = (byResource.get(row.resourceId) ?? []).filter(
      (zone) =>
        zone.environmentId === row.environmentId && visibleZones.has(zone.id),
    );
    const owners = (byResource.get(row.resourceId) ?? []).filter(
      (z) => z.environmentId === row.environmentId,
    );
    const canResolve =
      owners.length > 0 &&
      owners.every((z) =>
        hasRole(grants, "editor", committedZonePath(nodes, z)),
      );
    return scoped.length || canReadEnvironment(row.environmentId)
      ? [{ ...row, canResolve, zones: scoped.map((zone) => zone.name) }]
      : [];
  });
  for (const item of resources) {
    if (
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
