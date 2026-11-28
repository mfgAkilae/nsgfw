import { isDeepStrictEqual } from "node:util";
import type { WriteState } from "@nsgfw/engine";
import type { Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";

type Policy = WriteState["nsgs"][number];
type Association = WriteState["subnets"][number];
type Value = Policy | Association;
type Timeline = {
  value: Value | null;
  confirmed: string | null;
  earliestChange: string;
};
type Interval = { from: string; until: string; current: boolean };

function intervals(
  writes: Timeline[],
  deployed: Value | undefined,
  end: string,
  windowStart: string,
) {
  let until = end;
  let current = true;
  const result: (Interval & { value: Value })[] = [];
  // Unresolved writes can already have changed the resource. The publish
  // timestamp is a lower bound on dispatch, even after takeover and retries.
  for (const write of writes) {
    if (until <= windowStart) break;
    if (
      write.confirmed &&
      write.value &&
      write.confirmed < until &&
      (!current || isDeepStrictEqual(write.value, deployed))
    )
      result.push({
        value: write.value,
        from: write.confirmed,
        until,
        current,
      });
    if (write.earliestChange < until) until = write.earliestChange;
    current = false;
  }
  return result;
}

export async function ruleHitBindings(
  db: Kysely<Database>,
  environment: string,
  zones: Zone[],
  end: string,
  windowStart: string,
) {
  if (!zones.length)
    return new Map<string, Map<string, (Interval & { id: string })[]>>();
  const resources = [
    ...new Set(
      zones.flatMap(({ subnetId, managedNsgId }) => [
        subnetId.toLowerCase(),
        managedNsgId.toLowerCase(),
      ]),
    ),
  ];
  const { rows: changes } = await sql<{
    resource: string;
    timeline: Timeline[];
    deployed: Value | null;
  }>`
    with writes as (
      select lower(w.resource_id) resource, w.engine_value value,
        case when w.status='confirmed' then w.confirmed_at end confirmed,
        v.committed_at, case when w.status in ('inflight','uncertain') then null
          else coalesce(w.confirmed_at,w.retry_started_at,v.committed_at) end ordered_at
      from arm_resource_write w join version_commit v on v.number=w.version
      where w.environment_id=${environment} and lower(w.resource_id)=any(${resources}::text[])
        and v.committed_at<=${end}::timestamptz
        and w.kind in ('createNsg','updateNsg','deleteNsg','associateSubnet')
        and (w.status in ('confirmed','inflight','uncertain') or (w.status='failed' and (w.accepted or w.attempts>0)))
    ), adopted as (
      -- In-place Import can confirm the subnet association without a subnet PUT.
      select distinct on (lower(d.resource_id)) lower(d.resource_id) resource,
        d.value,v.committed_at confirmed,v.committed_at,v.committed_at ordered_at
      from deployed_state d join zone_operation z on z.verb='onboard'
        and z.zone_id=d.value->>'zoneId' and lower(z.value->>'subnetId')=lower(d.resource_id)
        and z.value->>'environmentId'=d.environment_id::text
        and z.pins#>>'{import,disposition}'='adopt'
        and lower(z.pins#>>'{import,nsgId}')=lower(d.value->>'nsgId')
      join version_commit v on v.set_id=z.set_id and z.revision<=v.revision
      where d.environment_id=${environment} and d.kind='subnet'
        and lower(d.resource_id)=any(${resources}::text[])
        and v.committed_at<=${end}::timestamptz
        and not exists(select from writes w where w.resource=lower(d.resource_id))
      order by lower(d.resource_id),v.committed_at desc
    ), history as (
      select * from writes union all select * from adopted
    )
    select h.resource, jsonb_agg(jsonb_build_object('value',h.value,
      'confirmed',to_char(h.confirmed at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'earliestChange',to_char(h.committed_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      order by h.ordered_at desc nulls first, h.committed_at desc) timeline, d.value deployed
    from history h left join deployed_state d on d.environment_id=${environment}
      and lower(d.resource_id)=h.resource
    group by h.resource,d.value
  `.execute(db);
  // Compare timestamps with fixed microsecond precision. Flow timestamps from
  // JavaScript carry milliseconds and need the same lexical representation.
  const preciseEnd = end.replace(/Z$/, "000Z");
  const byResource = new Map(
    changes.map(({ resource, timeline, deployed }) => [
      resource,
      intervals(
        timeline,
        deployed ?? undefined,
        preciseEnd,
        windowStart.replace(/Z$/, "000Z"),
      ),
    ]),
  );
  return new Map(
    zones.map((zone) => {
      const nsg = zone.managedNsgId.toLowerCase();
      const names = new Map<string, (Interval & { id: string })[]>();
      for (const policy of byResource.get(nsg) ?? []) {
        if (
          !("managedNsgId" in policy.value) ||
          policy.value.zoneId !== zone.id ||
          policy.value.managed === false
        )
          continue;
        for (const association of byResource.get(zone.subnetId.toLowerCase()) ??
          []) {
          if (
            !("subnetId" in association.value) ||
            association.value.zoneId !== zone.id ||
            association.value.nsgId?.toLowerCase() !== nsg
          )
            continue;
          const from =
            policy.from > association.from ? policy.from : association.from;
          const until =
            policy.until < association.until ? policy.until : association.until;
          if (from >= until) continue;
          for (const { name, origin } of [
            ...policy.value.inbound,
            ...policy.value.outbound,
          ]) {
            if (origin?.kind !== "rule") continue;
            const key = name.toLowerCase();
            const list = names.get(key) ?? [];
            list.push({
              id: origin.ruleId,
              from,
              until,
              current: policy.current && association.current,
            });
            names.set(key, list);
          }
        }
      }
      return [zone.id, names] as const;
    }),
  );
}
