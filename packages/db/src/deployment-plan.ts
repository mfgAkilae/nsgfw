import { sql, type Kysely } from "kysely";
import {
  armSecurityRules,
  planWrites,
  remainingSettleDependencies,
  type WriteEdge,
  type RecentWrite,
  WriteOrderError,
  versionWriteState,
  type WriteState,
} from "@nsgfw/engine";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import type { ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { auditDeployment, type DeploymentChange } from "./deployment-audit.js";
import { armWriteWaits, recordLegacySettle } from "./arm-write-waits.js";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import type { Zone } from "@nsgfw/model";
import { versionEntities } from "./version-values.js";

import type { LeaseGuard } from "./deployment-lease.js";

export const publicationLock = sql`select pg_advisory_xact_lock(1314080582,69)`;
export async function prepareDeployment(
  db: Kysely<Database>,
  tenant: string,
  env: string,
  guard: LeaseGuard,
  workerStartedAt: string,
) {
  return auditTransaction(db, async (trx, record) => {
    await publicationLock.execute(trx);
    await guard(trx);
    const {
      rows: [job],
    } = await sql<{
      version: number;
      status: string;
      write_order_recorded: boolean;
    }>`select version,status,write_order_recorded from arm_deployment where environment_id=${env} order by version desc limit 1`.execute(
      trx,
    );
    if (!job) return;
    // Establish the recovery floor while the previous Version still owns its
    // pending writes. A successor planned in this transaction inherits it.
    await sql`update arm_deployment set settle_sweep_active=true,
      settle_from=greatest(settle_from,${workerStartedAt}::timestamptz,
        case when settle_sweep_active then clock_timestamp() end)
      where environment_id=${env} and status='running'`.execute(trx);
    if (!job.write_order_recorded && ["running", "failed"].includes(job.status))
      await recordLegacySettle(trx, env, job.version);
    const requests = await sql<{
      version: number;
      write_ids: string[];
    }>`delete from arm_deployment_retry where environment_id=${env} returning version,write_ids`.execute(
      trx,
    );
    const retry = requests.rows.find((r) => r.version === job.version);
    if (retry && ["running", "waiting", "failed"].includes(job.status)) {
      // A blocked descendant has never been sent. Release it back to the
      // dependency check when its prerequisite is retried. Other failures stay put.
      await sql`with recursive resumed(id) as (
        select unnest(${retry.write_ids}::text[])
        union select w.id from arm_resource_write w join resumed r
        on exists(select from jsonb_to_recordset(w.dependencies) dep(id text,version int)
          where dep.id=r.id and coalesce(dep.version,w.version)=w.version)
        where w.environment_id=${env} and w.version=${job.version} and w.status='failed' and w.error='Dependency failed.'
      ) update arm_resource_write set status=case when status='uncertain' then 'inflight' else 'pending' end,
        recovering=status='uncertain', accepted=status='uncertain' and accepted,
        operation=case when status='uncertain' then operation end, retry_started_at=null,due_at=clock_timestamp(),error=null
        where environment_id=${env} and version=${job.version} and status in ('failed','uncertain') and id in(select id from resumed)`.execute(
        trx,
      );
      // With zero planned writes the failure was in planning. A failed final
      // verification already has its plan and repeats only the readbacks.
      const plan =
        await sql`select from arm_resource_write where environment_id=${env} and version=${job.version} limit 1`.execute(
          trx,
        );
      job.status = plan.rows.length ? "running" : "queued";
      if (job.status === "queued")
        await sql`update arm_resource_write set rechecked_for=null where environment_id=${env} and version<${job.version} and status='uncertain'`.execute(
          trx,
        );
      await sql`update arm_deployment set status=${job.status},precheck_due_at=null,
        prechecked=prechecked and not exists(select from arm_resource_write where environment_id=${env} and version=${job.version} and status='pending' and precheck_denied),verify_started_at=null,verify_due_at=null,error=null where environment_id=${env} and version=${job.version}`.execute(
        trx,
      );
      await auditDeployment(trx, record, tenant, [
        { environment_id: env, version: job.version, status: job.status },
      ]);
    }
    const superseded =
      await sql<DeploymentChange>`update arm_deployment set status='superseded' where environment_id=${env} and version<${job.version} and status in ('queued','running','failed') and not exists(select from arm_resource_write w where (w.environment_id,w.version)=(arm_deployment.environment_id,arm_deployment.version) and w.status='inflight') returning environment_id,version,status`.execute(
        trx,
      );
    await auditDeployment(trx, record, tenant, superseded.rows);
    await sql`update arm_resource_write set status='superseded' where environment_id=${env} and version<${job.version} and status='pending'`.execute(
      trx,
    );
    if (job.status !== "queued") {
      // 013c marked unsent local descendants failed. Repair them while holding
      // the worker lease; schema migration itself never mutates leased rows.
      if (
        !job.write_order_recorded &&
        ["running", "failed"].includes(job.status)
      ) {
        await sql`update arm_resource_write set status='pending',error=null
          where environment_id=${env} and version=${job.version} and status='failed'
          and error='Dependency failed.' and retry_started_at is null and jsonb_array_length(dependencies)>0`.execute(
          trx,
        );
      }
      return;
    }
    // A later Version gets one read-only reconciliation of an expired intent.
    // Keep the original deadline so a nonterminal monitor cannot start another retry window.
    await sql`update arm_resource_write set status='inflight',due_at=clock_timestamp(),rechecked_for=${job.version}
      where environment_id=${env} and version<${job.version} and status='uncertain'
      and rechecked_for is distinct from ${job.version}`.execute(trx);
    const { rows: unresolved } = await sql<{
      status: "inflight" | "uncertain";
      environment_id: string;
      resource_id: string;
      engine_value:
        WriteState["nsgs"][number] | WriteState["subnets"][number] | null;
    }>`select w.environment_id,w.resource_id,w.engine_value,w.status from arm_resource_write w join environment e on e.id=w.environment_id
      where e.tenant_id=${tenant} and w.version<${job.version} and w.status in ('inflight','uncertain')`.execute(
      trx,
    );
    const own = unresolved.find((w) => w.environment_id === env);
    if (own) {
      if (own.status === "uncertain") {
        const failed =
          await sql<DeploymentChange>`update arm_deployment set status='failed',error=${"Previous ARM operation remains unresolved: " + own.resource_id}
          where environment_id=${env} and version=${job.version} returning environment_id,version,status,error`.execute(
            trx,
          );
        await auditDeployment(trx, record, tenant, failed.rows);
      }
      return;
    }
    const version = job.version;
    const stored = await trx
      .selectFrom("version_translation")
      .select(["inventory", "nsgs"])
      .where("version", "=", version)
      .executeTakeFirstOrThrow();
    const catalog = await trx
      .selectFrom("environment")
      .select(["id", "flush_connection"])
      .where("tenant_id", "=", tenant)
      .execute();
    const envs = new Map(catalog.map((e) => [e.id, e.flush_connection]));
    const zones = (
      await versionEntities(trx, version).where("kind", "=", "zone").execute()
    ).flatMap((z) =>
      z.kind === "zone" && envs.has(z.value.environmentId) ? [z.value] : [],
    );
    // Retirement removes the active Zone, while its NSG and subnet remain managed.
    // Resolve the historical association inside this tenant before planning from it.
    const retired = stored.nsgs.flatMap((n) =>
      n.retiredSubnet
        ? [
            {
              zone_id: n.zoneId,
              nsg: n.managedNsgId.toLowerCase(),
              subnet: n.retiredSubnet.id.toLowerCase(),
            },
          ]
        : [],
    );
    const history = retired.length
      ? (
          await sql<{ value: Zone }>`select distinct on(r.nsg) z.value
      from jsonb_to_recordset(${JSON.stringify(retired)}::jsonb) r(zone_id text,nsg text,subnet text)
      join rule_base_value z on z.kind='zone' and z.id=r.zone_id and z.first_version<=${version}
        and lower(z.value->>'managedNsgId')=r.nsg and lower(z.value->>'subnetId')=r.subnet
      join environment e on e.id::text=z.value->>'environmentId' and e.tenant_id=${tenant}
      order by r.nsg,z.first_version desc`.execute(trx)
        ).rows.map((row) => row.value)
      : [];
    const managed = [...history, ...zones];
    const byNsg = new Map(
      managed.map((z) => [z.managedNsgId.toLowerCase(), z]),
    );
    const bySubnet = new Map(managed.map((z) => [z.subnetId.toLowerCase(), z]));
    const nsgs = stored.nsgs.filter((n) =>
      byNsg.has(n.managedNsgId.toLowerCase()),
    );
    const target = versionWriteState({
      base: { zones },
      inventory: stored.inventory,
      nsgs,
    });
    const resources = await trx
      .selectFrom("deployed_state")
      .selectAll()
      .where("environment_id", "in", [...envs.keys()])
      .execute();
    const deployed: WriteState = {
      nsgs: resources.flatMap((r) =>
        "managedNsgId" in r.value ? [r.value] : [],
      ),
      subnets: resources.flatMap((r) =>
        "subnetId" in r.value ? [r.value] : [],
      ),
    };
    const { rows: observed } = await sql<{
      vnets: NetworkObservation["vnets"];
    }>`select o.snapshot->'vnets' vnets from network_observation o join environment e on e.id=o.environment_id where o.complete and e.tenant_id=${tenant}`.execute(
      trx,
    );
    const facts = {
      pinnedVnets: stored.inventory.vnets ?? [],
      observedVnets: observed.flatMap((o) => o.vnets),
    };
    let plan: ReturnType<typeof planWrites>;
    try {
      plan = planWrites(deployed, target, facts);
    } catch (error) {
      // This error also goes to the Environment Audit log. Peer Zones and
      // packet witnesses belong only in a separately scope-filtered projection.
      const cycle = error instanceof WriteOrderError ? error.cycle : null;
      const reason = cycle ? "Not orderable." : "Incomplete write plan inputs.";
      const failed =
        await sql<DeploymentChange>`update arm_deployment set status='failed',error=${reason},
          write_order_cycle=${cycle ? JSON.stringify(cycle) : null}::jsonb
          where version=${version} and environment_id=${env} and status='queued' returning environment_id,version,status,error`.execute(
          trx,
        );
      await auditDeployment(trx, record, tenant, failed.rows);
      return;
    }
    const instance = await trx
      .selectFrom("nsgfw_instance")
      .select("id")
      .executeTakeFirstOrThrow();
    const owners = new Map(
      resources.map((r) => [r.resource_id.toLowerCase(), r]),
    );
    const policies = new Map(
      nsgs.map((n) => [n.managedNsgId.toLowerCase(), n]),
    );
    const associations = new Map(
      target.subnets.map((s) => [s.subnetId.toLowerCase(), s]),
    );
    const regions = new Map(
      stored.inventory.subnets?.map((s) => [s.id.toLowerCase(), s.region]),
    );
    const timing = await sql<{
      id: string;
      seconds: number;
    }>`select id,(value::text)::int as seconds from version_fact where kind='setting' and id in ('settleSeconds','privateEndpointSettleSeconds')
      and first_version<=${version} and (end_version is null or end_version>${version})`.execute(
      trx,
    );
    const seconds = new Map(timing.rows.map((s) => [s.id, s.seconds]));
    const settle = seconds.get("settleSeconds") ?? 10,
      privateSettle = seconds.get("privateEndpointSettleSeconds") ?? 30;
    // The previous opener may still be waiting on recovery long after its
    // closer aged out of the ordinary confirmation window. Replan with those
    // predecessors too, including when intervening queued Versions never ran.
    const {
      rows: [prior],
    } = await sql<{
      version: number;
      floor: string | null;
      ids: string[];
    }>`select d.version,d.settle_from::text as floor,array(select w.id from arm_resource_write w
        where (w.environment_id,w.version)=(d.environment_id,d.version) and w.status in ('pending','inflight','superseded')) as ids
      from arm_deployment d where d.environment_id=${env} and d.version<${version} and exists(select from arm_resource_write w
        where (w.environment_id,w.version)=(d.environment_id,d.version)) order by d.version desc limit 1`.execute(
      trx,
    );
    const active = prior
      ? (
          await armWriteWaits(trx, tenant, env, prior.version, prior.ids, true)
        ).filter((w) => w.seconds > 0 && w.readyAt !== null)
      : [];
    // For an ambiguous preimage the engine fences all openings behind the
    // latest success. Keep the longest still-active interval on each opener.
    active.sort((a, b) => b.seconds - a.seconds);
    const recoveryFloor = active.length ? (prior?.floor ?? null) : null;
    const predecessors = active.flatMap((w) =>
      w.dependencyId === null
        ? []
        : [{ id: w.dependencyId, version: w.dependencyVersion }],
    );
    const recent = await sql<
      RecentWrite & { version: number }
    >`select w.id,w.version,w.previous_value as previous,w.confirmed_at as "confirmedAt",coalesce(w.succeeded_at,w.confirmed_at) as "succeededAt" from arm_resource_write w join environment e on e.id=w.environment_id
      where e.tenant_id=${tenant} and w.version<=${version} and w.confirmed_at is not null and
        (w.confirmed_at>clock_timestamp()-${Math.max(settle, privateSettle)}*interval '1 second'
        or (w.version,w.id) in (select version,id from jsonb_to_recordset(${JSON.stringify(predecessors)}::jsonb) p(version int,id text)))`.execute(
      trx,
    );
    const inherited = remainingSettleDependencies(
      deployed,
      target,
      facts,
      recent.rows,
      settle,
      privateSettle,
    );
    type Dependency = Pick<WriteEdge, "wait" | "crossings"> & {
      id: string;
      seconds: number;
      version?: number;
    };
    const dependencies = new Map<string, Dependency[]>();
    function addDependency(after: string, dep: Dependency) {
      const deps = dependencies.get(after) ?? [];
      deps.push(dep);
      dependencies.set(after, deps);
    }
    // Keep the absolute floor for pending rows consumed by pre-020 workers.
    const due = new Map<string, number>();
    for (const {
      after,
      predecessor,
      wait,
      crossings,
      seconds: plannedSeconds,
    } of inherited) {
      const carried = active.find(
        (w) =>
          w.writeId === after &&
          (!crossings.length ||
            (w.dependencyId === predecessor.id &&
              w.dependencyVersion === predecessor.version)),
      );
      const seconds = Math.max(plannedSeconds, carried?.seconds ?? 0);
      const at =
        Math.max(
          (predecessor.succeededAt ?? predecessor.confirmedAt).getTime(),
          recoveryFloor ? Date.parse(recoveryFloor) : 0,
        ) +
        seconds * 1000 +
        1;
      due.set(after, Math.max(at, due.get(after) ?? 0));
      addDependency(after, {
        id: predecessor.id,
        version: predecessor.version,
        wait: carried && carried.seconds > plannedSeconds ? carried.wait : wait,
        crossings,
        seconds,
      });
    }
    // Legacy inherited waits carry only an absolute deadline. Preserve it on
    // the same opener when the predecessor identity cannot be reconstructed.
    const legacy = new Map<string, { seconds: number; confirmedAt: string }>();
    for (const barrier of active) {
      if (barrier.dependencyId !== null || !barrier.readyAt) continue;
      const until = barrier.readyAt.getTime() + 1;
      due.set(barrier.writeId, Math.max(until, due.get(barrier.writeId) ?? 0));
      legacy.set(barrier.writeId, {
        seconds: barrier.seconds,
        confirmedAt: new Date(until - barrier.seconds * 1000).toISOString(),
      });
    }
    for (const { before, after, wait, crossings } of plan.edges) {
      const seconds =
        wait === "succeeded" ? 0 : wait === "settle" ? settle : privateSettle;
      addDependency(after, { id: before, wait, crossings, seconds });
    }
    const writes = plan.writes.map((write, position) => {
      const id = write.resourceId.toLowerCase(),
        subnet = write.kind === "associateSubnet";
      const zone = (subnet ? bySubnet : byNsg).get(id);
      const previous = owners.get(id);
      const owner = zone?.environmentId ?? previous?.environment_id;
      const baseline = previous?.arm_state;
      const region =
        regions.get(zone?.subnetId.toLowerCase() ?? id) ??
        (baseline?.kind === "nsg" ? baseline.location : null);
      if (!owner) throw new Error("Deployment resource without Environment.");
      const value = subnet ? associations.get(id) : policies.get(id);
      let arm: ArmTarget | null = null;
      if (value && "managedNsgId" in value) {
        arm = {
          kind: "nsg",
          rules: armSecurityRules(value),
          location: region ?? null,
          tags: {
            "nsgfw-managed-by": instance.id,
            "nsgfw-zone": value.zoneId,
            "nsgfw-version": String(version),
          },
          flushConnection: envs.get(owner) ?? false,
        };
      } else if (value) arm = { kind: "subnet", nsgId: value.nsgId };
      return {
        region,
        previous_value: previous?.value ?? null,
        due_at: due.has(write.id)
          ? new Date(due.get(write.id) ?? 0).toISOString()
          : null,
        legacy_settle: legacy.get(write.id) ?? null,
        scopes: zone ? zoneScopes([zone]) : ["environment:" + owner],
        environment_id: owner,
        id: write.id,
        position,
        resource_id: write.resourceId,
        kind: write.kind,
        target: arm,
        engine_value: value ?? null,
        dependencies: dependencies.get(write.id) ?? [],
      };
    });
    // Check both possible outcomes of each unresolved operation. Crossings
    // depend on pairs of Zones, so each ambiguous peer can be examined separately.
    const ownerOf = (resource: string) =>
      byNsg.get(resource)?.environmentId ??
      bySubnet.get(resource)?.environmentId ??
      owners.get(resource)?.environment_id;
    for (const pending of unresolved) {
      const id = pending.resource_id.toLowerCase();
      if (ownerOf(id) === env) return;
      const projected: WriteState = {
        nsgs: deployed.nsgs
          .filter((n) => n.managedNsgId.toLowerCase() !== id)
          .concat(
            pending.engine_value && "managedNsgId" in pending.engine_value
              ? [pending.engine_value]
              : [],
          ),
        subnets: deployed.subnets
          .filter((n) => n.subnetId.toLowerCase() !== id)
          .concat(
            pending.engine_value && "subnetId" in pending.engine_value
              ? [pending.engine_value]
              : [],
          ),
      };
      // During the old operation this peer can move only to its in-flight target.
      const during: WriteState = {
        nsgs: [
          ...target.nsgs.filter(
            (n) =>
              ownerOf(n.managedNsgId.toLowerCase()) !== pending.environment_id,
          ),
          ...projected.nsgs.filter(
            (n) =>
              ownerOf(n.managedNsgId.toLowerCase()) === pending.environment_id,
          ),
        ],
        subnets: [
          ...target.subnets.filter(
            (n) => ownerOf(n.subnetId.toLowerCase()) !== pending.environment_id,
          ),
          ...projected.subnets.filter(
            (n) => ownerOf(n.subnetId.toLowerCase()) === pending.environment_id,
          ),
        ],
      };
      try {
        const edges = [
          ...plan.edges,
          ...planWrites(deployed, during, facts).edges,
          ...planWrites(projected, target, facts).edges,
        ];
        if (
          edges.some((edge) => {
            const before = ownerOf(
              edge.before.slice(edge.before.indexOf(":") + 1),
            );
            const after = ownerOf(
              edge.after.slice(edge.after.indexOf(":") + 1),
            );
            return (
              (before === pending.environment_id && after === env) ||
              (after === pending.environment_id && before === env)
            );
          })
        )
          return;
      } catch {
        // A hypothetical state cannot establish independence.
        return;
      }
    }
    const affected = [...new Set(writes.map((w) => w.environment_id))];
    if (affected.length)
      await sql`insert into arm_deployment(environment_id,version) select unnest(${affected}::uuid[]),${version} on conflict do nothing`.execute(
        trx,
      );
    const local = writes.filter((w) => w.environment_id === env);
    for (let offset = 0; offset < local.length; offset += 100) {
      await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,dependencies,previous_value,due_at,scopes,legacy_settle,region)
        select environment_id,${version},id,position,resource_id,kind,target,engine_value,dependencies,previous_value,coalesce(due_at,clock_timestamp()),scopes,legacy_settle,region
        from jsonb_to_recordset(${JSON.stringify(local.slice(offset, offset + 100))}::jsonb)
          as w(environment_id uuid,id text,position int,resource_id text,kind text,target jsonb,engine_value jsonb,dependencies jsonb,previous_value jsonb,due_at timestamptz,scopes jsonb,legacy_settle jsonb,region text)`.execute(
        trx,
      );
    }
    const started =
      await sql<DeploymentChange>`update arm_deployment set status='running',write_order_recorded=true,
        settle_sweep_active=true,settle_from=greatest(${workerStartedAt}::timestamptz,
          ${recoveryFloor}::timestamptz) where environment_id=${env} and version=${version} and status='queued' returning environment_id,version,status`.execute(
        trx,
      );
    await auditDeployment(trx, record, tenant, started.rows);
  });
}
