import type { RuleHit, RuleHitReader, Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import type { CoverageAccess } from "./coverage-access.js";
import type { Database } from "./index.js";
import { withFlowQuerySlot } from "./zone-flows.js";
import { committedNsg } from "./zone-rules.js";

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
      const prior = await sql<{ result: ZoneHits[]; attempted_at: Date }>`
        select result, attempted_at from environment_rule_hits
        where environment_id=${id} and identity=${identity} and window_days=${days}
      `.execute(trx);
      const previous = prior.rows[0];
      if (previous && now.getTime() - previous.attempted_at.getTime() < 3600000)
        return;
      const { rows } = await sql<{ zone: Zone; version: number }>`
        select value as zone,(select max(number) from rule_base_version) as version
        from rule_base_value where kind='zone' and end_version is null and value->>'environmentId'=${id}
      `.execute(trx);
      const eligible = (
        await Promise.all(
          rows.map(async ({ zone, version }) => {
            const nsg = await committedNsg(trx, zone, version);
            if (!nsg) return [];
            const origins = new Map(
              [...nsg.inbound, ...nsg.outbound].flatMap(({ name, origin }) =>
                origin.kind === "rule"
                  ? [[name.toLowerCase(), origin.ruleId] as const]
                  : [],
              ),
            );
            return origins.size ? [{ zone, origins }] : [];
          }),
        )
      ).flat();
      let measured;
      try {
        measured = eligible.length
          ? await withFlowQuerySlot(trx, () =>
              read(
                eligible.map(({ zone }) => zone),
                days,
                now,
              ),
            )
          : { rows: [], completeGroups: [] };
        if (!measured) return; // A later sweep can take a free query slot.
      } catch {
        // Preserve the last successful measurement through timeouts and partial responses.
        console.warn("Rule hits refresh failed for Environment " + id);
      }
      let result = previous?.result ?? [];
      if (measured) {
        const { rows: counts, completeGroups } = measured;
        const byGroup = new Map<string, typeof counts>();
        for (const row of counts) {
          const list = byGroup.get(row.aclGroup) ?? [];
          list.push(row);
          byGroup.set(row.aclGroup, list);
        }
        const complete = new Set(completeGroups);
        result = eligible.map(({ zone, origins }) => {
          const group = zone.managedNsgId.toLowerCase();
          const flows = byGroup.get(group) ?? [];
          const hits = new Map<string, RuleHit>();
          const coverage = flows.reduce<RuleHit | undefined>(
            (span, flow) => mergeHits(span, { ...flow, checkedAt, count: 0 }),
            undefined,
          );
          if (coverage && complete.has(group))
            for (const id of origins.values()) hits.set(id, coverage);
          for (const { aclRule, count, oldest, newest } of flows) {
            const name = aclRule.toLowerCase();
            const id =
              origins.get(name) ?? origins.get(name.replace(/^userrule_/, ""));
            if (id)
              hits.set(
                id,
                mergeHits(hits.get(id), {
                  count,
                  oldest,
                  newest,
                  checkedAt,
                }),
              );
          }
          const ruleIds = new Set(origins.values());
          return {
            zone,
            rules: [...ruleIds].map((id) => [id, hits.get(id) ?? null]),
          };
        });
      }
      if (
        result.some(({ rules }) =>
          rules.some(
            ([, hit]) => hit !== null && !Number.isSafeInteger(hit.count),
          ),
        )
      )
        throw new Error("Rule hit count exceeds the numeric range.");
      await sql`
        insert into environment_rule_hits(environment_id,identity,window_days,attempted_at,result)
        select id,${identity},${days},${checkedAt}::timestamptz,${JSON.stringify(result)}::jsonb
        from environment where id=${id} and hits_window_days=${days}
        on conflict(environment_id) do update set identity=excluded.identity,
          window_days=excluded.window_days, attempted_at=excluded.attempted_at, result=excluded.result
      `.execute(trx);
    });
  }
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
  const { rows } = await sql<{ zone: Zone; rules: ZoneHits["rules"] }>`
    select z.value as zone, s.entry->'rules' as rules
    from environment_rule_hits h join environment e on e.id=h.environment_id,
      lateral jsonb_array_elements(h.result) s(entry)
    join rule_base_value z on z.kind='zone' and z.end_version is null and z.id=s.entry->'zone'->>'id'
        and z.value->>'environmentId'=s.entry->'zone'->>'environmentId'
        and lower(z.value->>'subnetId')=lower(s.entry->'zone'->>'subnetId')
        and lower(z.value->>'managedNsgId')=lower(s.entry->'zone'->>'managedNsgId')
    where h.identity=${identity} and e.tenant_id=${tenant} and e.hits_window_days=h.window_days
  `.execute(db);
  const incomplete = new Set<string>();
  for (const { zone, rules } of rows) {
    if (!access.canReadZone(zone)) continue;
    for (const [id, measurement] of rules) {
      if (!hits.has(id) || !committed.has(id)) continue;
      if (!measurement) {
        incomplete.add(id);
        continue;
      }
      hits.set(id, mergeHits(hits.get(id) ?? undefined, measurement));
    }
  }
  for (const [id, hit] of hits)
    if (
      hit &&
      (!Number.isSafeInteger(hit.count) ||
        (hit.count === 0 && incomplete.has(id)))
    )
      hits.set(id, null);
  return Object.fromEntries(hits);
}
