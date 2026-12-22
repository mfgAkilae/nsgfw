import type { RuleHit, RuleHitReader, RuleHitRow, Zone } from "@nsgfw/model";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import { sql, type Kysely } from "kysely";
import type { CoverageAccess } from "./coverage-access.js";
import type { Database } from "./index.js";
import { withFlowQuerySlot } from "./zone-flows.js";
import { ruleHitBindings } from "./rule-hit-bindings.js";

interface ZoneHits {
  zone: Zone;
  rules: [string, RuleHit | null][];
}

export async function refreshRuleHits(
  db: Kysely<Database>,
  tenant: string,
  identity: string,
  read: RuleHitReader,
  clock = () => new Date(),
) {
  const environments = await db
    .selectFrom("environment")
    .select("id")
    .where("tenant_id", "=", tenant)
    .execute();
  for (const { id } of environments) {
    await db.transaction().execute(async (trx) => {
      const lock = await sql<{
        ok: boolean;
      }>`select pg_try_advisory_xact_lock(1314080593,hashtext(${id})) as ok`.execute(
        trx,
      );
      if (!lock.rows[0]?.ok) return;
      const environment = await trx
        .selectFrom("environment")
        .select("hits_window_days")
        .where("id", "=", id)
        .where("tenant_id", "=", tenant)
        .executeTakeFirst();
      if (!environment) return;
      const days = environment.hits_window_days;
      const now = clock(),
        checkedAt = now.toISOString();
      const prior = await sql<{ result: ZoneHits[]; next_read_at: Date }>`
        select result, next_read_at from environment_rule_hits
        where environment_id=${id} and identity=${identity} and window_days=${days}
      `.execute(trx);
      const previous = prior.rows[0];
      if (previous && now < previous.next_read_at) return;
      const { rows } = await sql<{ zone: Zone }>`
        select value as zone from rule_base_value
        where kind='zone' and end_version is null and value->>'environmentId'=${id}
      `.execute(trx);
      const zones = rows.map(({ zone }) => zone);
      const windowStart = new Date(
        now.getTime() - days * 86400000,
      ).toISOString();
      const bindings = await ruleHitBindings(
        trx,
        id,
        zones,
        checkedAt,
        windowStart,
      );
      const eligible = zones.filter((zone) =>
        [...(bindings.get(zone.id)?.values() ?? [])]
          .flat()
          .some(({ from, until }) => from < until),
      );
      let measured;
      let delay = 3600000;
      try {
        measured = eligible.length
          ? await withFlowQuerySlot(trx, () => read(eligible, days, now))
          : { rows: [], completeGroups: [] };
        if (!measured) delay = 0; // The next sweep can take a free query slot.
      } catch (error) {
        if (error instanceof AzureReadDeferred)
          delay = Math.max(delay, error.retryMs);
        // Preserve the last successful measurement through timeouts and partial responses.
        console.warn("Rule hits refresh failed for Environment " + id);
      }
      let result: ZoneHits[];
      if (!measured) {
        // A deployed Rule without a measurement in one Zone needs its null
        // here. Without it, the total of the other Zones looks complete.
        result = zones.map((zone) => {
          const kept = new Map(
            previous?.result.find((entry) => sameResources(entry.zone, zone))
              ?.rules,
          );
          const ids = [...(bindings.get(zone.id)?.values() ?? [])]
            .flat()
            .map(({ id }) => id);
          return {
            zone,
            rules: [...new Set(ids)].map((id) => [id, kept.get(id) ?? null]),
          };
        });
      } else {
        const { rows: counts, completeGroups } = measured;
        const byGroup = new Map<string, typeof counts>();
        for (const row of counts) {
          const list = byGroup.get(row.aclGroup) ?? [];
          list.push(row);
          byGroup.set(row.aclGroup, list);
        }
        const complete = new Set(completeGroups);
        result = zones.map((zone) => {
          const group = zone.managedNsgId.toLowerCase();
          const flows = byGroup.get(group) ?? [];
          const names = bindings.get(zone.id) ?? new Map<string, never[]>();
          const hits = new Map<string, RuleHit>();
          const unknown = new Set<string>();
          const observed = new Map<string, typeof flows>();
          if (complete.has(group)) {
            // Every current Rule on this NSG shares the policy and association interval.
            let coverage: RuleHit | undefined;
            const current = [...names.values()]
              .flat()
              .filter((binding) => binding.current);
            const sample = current[0];
            if (sample) {
              for (const row of flows)
                if (covers(sample, row))
                  coverage = mergeHits(coverage, {
                    oldest: row.oldest,
                    newest: row.newest,
                    checkedAt,
                    count: 0,
                  });
            }
            if (coverage) for (const { id } of current) hits.set(id, coverage);
          }
          for (const row of flows) {
            const rawName = row.aclRule.toLowerCase();
            const name = names.has(rawName)
              ? rawName
              : rawName.replace(/^userrule_/, "");
            const candidates = names.get(name) ?? [];
            if (!candidates.length || row.count === 0) continue;
            const earlier = observed.get(name) ?? [];
            const duplicatePossible = earlier.some(
              (other) =>
                other.workspace !== row.workspace && overlaps(other, row),
            );
            earlier.push(row);
            observed.set(name, earlier);
            const matches = candidates.filter((binding) =>
              covers(binding, row),
            );
            if (matches.length !== 1 || duplicatePossible) {
              for (const { id } of candidates) unknown.add(id);
              continue;
            }
            const binding = matches[0];
            if (binding)
              hits.set(
                binding.id,
                mergeHits(hits.get(binding.id), {
                  count: row.count,
                  oldest: row.oldest,
                  newest: row.newest,
                  checkedAt,
                }),
              );
          }
          const ruleIds = new Set(
            [...names.values()].flat().map(({ id }) => id),
          );
          return {
            zone,
            rules: [...ruleIds].map((id) => {
              const hit = hits.get(id);
              return [
                id,
                hit && Number.isSafeInteger(hit.count) && !unknown.has(id)
                  ? hit
                  : null,
              ];
            }),
          };
        });
      }
      const due = new Date(
        Math.min(8640000000000000, now.getTime() + delay),
      ).toISOString();
      await sql`
        insert into environment_rule_hits(environment_id,identity,window_days,next_read_at,result)
        select id,${identity},${days},${due}::timestamptz,${JSON.stringify(result)}::jsonb
        from environment where id=${id} and hits_window_days=${days}
        on conflict(environment_id) do update set identity=excluded.identity,
          window_days=excluded.window_days, next_read_at=excluded.next_read_at, result=excluded.result
      `.execute(trx);
    });
  }
}

function sameResources(left: Zone, right: Zone) {
  return (
    left.id === right.id &&
    left.subnetId.toLowerCase() === right.subnetId.toLowerCase() &&
    left.managedNsgId.toLowerCase() === right.managedNsgId.toLowerCase()
  );
}

function bounds(row: RuleHitRow) {
  return {
    first: row.oldest < row.intervalStart ? row.oldest : row.intervalStart,
    last: row.newest > row.intervalEnd ? row.newest : row.intervalEnd,
  };
}

function overlaps(left: RuleHitRow, right: RuleHitRow) {
  const a = bounds(left),
    b = bounds(right);
  return a.first <= b.last && b.first <= a.last;
}

// Only the binding bounds a row. The query selects records by their end, so the
// first processing interval of steady traffic starts before the hits window.
function covers(binding: { from: string; until: string }, row: RuleHitRow) {
  if (!row.intervalStart || !row.intervalEnd) return false;
  const { first, last } = bounds(row);
  // The provider parser normalizes times to milliseconds. Round the upper
  // bound outwards to avoid assigning sub-millisecond rows over a deployment.
  const afterLast = new Date(Date.parse(last) + 1)
    .toISOString()
    .replace(/Z$/, "000Z");
  return (
    first.replace(/Z$/, "000Z") >= binding.from && afterLast <= binding.until
  );
}

function mergeHits(previous: RuleHit | undefined, next: RuleHit): RuleHit {
  if (!previous) return next;
  return {
    count: previous.count + next.count,
    oldest: previous.oldest < next.oldest ? previous.oldest : next.oldest,
    newest: previous.newest > next.newest ? previous.newest : next.newest,
    checkedAt:
      previous.checkedAt < next.checkedAt ? previous.checkedAt : next.checkedAt,
  };
}

export async function visibleRuleHits(
  db: Kysely<Database>,
  tenant: string,
  identity: string | undefined,
  access: CoverageAccess,
  visible: ReadonlySet<string>,
  committed: ReadonlySet<string>,
) {
  const hits = new Map<string, RuleHit | null>(
    [...visible].map((id) => [id, null]),
  );
  if (!identity || !visible.size) return Object.fromEntries(hits);
  // A measurement of another identity or hits window counts as missing.
  const { rows } = await sql<{
    zone: Zone;
    rules: ZoneHits["rules"] | null;
    valid: boolean;
  }>`
    with measured as (
      select s.entry->'zone' as zone, s.entry->'rules' as rules,
        h.identity=${identity} and e.hits_window_days=h.window_days as valid
      from environment_rule_hits h join environment e on e.id=h.environment_id,
        lateral jsonb_array_elements(h.result) s(entry)
      where e.tenant_id=${tenant}
    )
    select z.value as zone, m.rules, m.valid
    from rule_base_value z join environment e on e.id::text=z.value->>'environmentId'
    left join measured m on z.id=m.zone->>'id'
        and z.value->>'environmentId'=m.zone->>'environmentId'
        and lower(z.value->>'subnetId')=lower(m.zone->>'subnetId')
        and lower(z.value->>'managedNsgId')=lower(m.zone->>'managedNsgId')
    where z.kind='zone' and z.end_version is null and e.tenant_id=${tenant}
  `.execute(db);
  const incomplete = new Set<string>();
  const missing: string[] = [];
  for (const { zone, rules, valid } of rows) {
    if (!access.canReadZone(zone)) continue;
    if (!rules) {
      missing.push(zone.id);
      continue;
    }
    for (const [id, measurement] of rules) {
      if (!hits.has(id) || !committed.has(id)) continue;
      if (!measurement || !valid) {
        incomplete.add(id);
        continue;
      }
      hits.set(id, mergeHits(hits.get(id) ?? undefined, measurement));
    }
  }
  // The worker stores an entry for every Zone. One without an entry is new or
  // re-homed since the last sweep, or an earlier release left it out.
  if (missing.length && [...hits.values()].some(Boolean)) {
    const deployed = await sql<{ id: string }>`
      select distinct rule#>>'{origin,ruleId}' as id
      from rule_base_value z join deployed_state d on d.kind='nsg'
          and d.environment_id::text=z.value->>'environmentId'
          and lower(d.resource_id)=lower(z.value->>'managedNsgId'),
        lateral jsonb_array_elements((d.value->'inbound')||(d.value->'outbound')) rule
      where z.kind='zone' and z.end_version is null and z.id=any(${missing}::text[])
        and rule#>>'{origin,kind}'='rule'
    `.execute(db);
    for (const { id } of deployed.rows) incomplete.add(id);
  }
  for (const [id, hit] of hits)
    if (hit && (!Number.isSafeInteger(hit.count) || incomplete.has(id)))
      hits.set(id, null);
  return Object.fromEntries(hits);
}
