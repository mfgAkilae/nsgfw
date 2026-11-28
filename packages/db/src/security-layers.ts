import { sql, type Kysely } from "kysely";
import type {
  AdminLayerRule,
  AvnmApplicability,
  LayerRead,
  NicLayerFacts,
  Zone,
  ZoneSecurityLayers,
} from "@nsgfw/model";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
export interface SecurityLayerFacts {
  avnm: ReadonlyMap<string, AdminLayerRule[] | null>;
  applicability: ReadonlyMap<string, AvnmApplicability | null>;
  nic: ReadonlyMap<string, NicLayerFacts | null>;
}

export function layerTargets(
  zones: readonly Zone[],
  subscriptions: readonly string[],
) {
  const allowed = new Set(subscriptions.map((id) => id.toLowerCase()));
  const vnets = new Set<string>();
  const subnets = new Set<string>();
  for (const zone of zones) {
    const vnet = zone.vnetId.toLowerCase();
    const subnet = zone.subnetId.toLowerCase();
    if (!allowed.has(vnet.split("/")[2] ?? "")) continue;
    const name = subnet.slice(vnet.length + "/subnets/".length);
    if (
      !subnet.startsWith(vnet + "/subnets/") ||
      !/^[\w.-]+$/.test(name) ||
      name === "." ||
      name === ".."
    )
      continue;
    vnets.add(vnet);
    subnets.add(subnet);
  }
  return { avnm: [...vnets].sort(), nic: [...subnets].sort() };
}

export async function saveSecurityLayers(
  db: Db,
  environment: string,
  revision: number,
  attemptedAt: Date,
  targets: ReturnType<typeof layerTargets>,
  facts: SecurityLayerFacts | undefined,
) {
  const avnm = [
    ...targets.avnm.map((id) => ({ id, facts: facts?.avnm.get(id) ?? null })),
    ...targets.nic.map((id) => ({
      id,
      facts: facts?.applicability.get(id) ?? null,
    })),
  ];
  const nic = targets.nic.map((id) => {
    const value = facts?.nic.get(id);
    return { id, facts: value ? { ...value, evidence: "arm" } : null };
  });
  for (const [layer, reads] of [
    ["avnm", avnm],
    ["nic", nic],
  ] as const) {
    const ids = reads.map(({ id }) => id);
    await sql`delete from security_layer_read where environment_id=${environment} and layer=${layer}
      and not(resource_id=any(${ids}::text[]))`.execute(db);
    await sql`insert into security_layer_read as r
        (environment_id, environment_revision, layer, resource_id, attempted_at, observed_at, complete, facts)
        select ${environment}::uuid,${revision},${layer},read.id,${attemptedAt}::timestamptz,
          case when read.facts is not null then statement_timestamp() end,
          read.facts is not null,read.facts
        from jsonb_to_recordset(${JSON.stringify(reads)}::jsonb) as read(id text,facts jsonb)
        on conflict(environment_id,layer,resource_id) do update set
          environment_revision=excluded.environment_revision,
          attempted_at=excluded.attempted_at,complete=excluded.complete,
          observed_at=coalesce(excluded.observed_at,case when r.environment_revision=excluded.environment_revision then r.observed_at end),
          facts=coalesce(excluded.facts,case when r.environment_revision=excluded.environment_revision then r.facts end)`.execute(
      db,
    );
  }
}

interface StoredRead {
  layer: "avnm" | "nic";
  resource_id: string;
  complete: boolean;
  attempted_at: Date;
  observed_at: Date | null;
  facts: unknown;
}

function view<T>(row: StoredRead | undefined): LayerRead<T> {
  if (!row) return { status: "pending", attemptedAt: null, observedAt: null };
  const attemptedAt = row.attempted_at.toISOString();
  const observedAt = row.observed_at?.toISOString() ?? null;
  return row.complete && observedAt
    ? { status: "complete", attemptedAt, observedAt, facts: row.facts as T }
    : { status: "unavailable", attemptedAt, observedAt };
}

/** Use after checking current Viewer access for the current committed Zone. */
export async function securityLayersForZone(
  db: Db,
  tenant: string,
  zone: Zone,
): Promise<ZoneSecurityLayers> {
  const vnet = zone.vnetId.toLowerCase();
  const subnet = zone.subnetId.toLowerCase();
  const { rows } = await sql<StoredRead>`
    select s.layer,s.resource_id,s.attempted_at,
      case when s.layer='nic' and s.facts->>'evidence' is distinct from 'arm' then false else s.complete end as complete,
      case when s.layer='nic' and s.facts->>'evidence' is distinct from 'arm' then null else s.observed_at end as observed_at,
      case when s.layer='nic' then s.facts-'evidence' else s.facts end as facts
    from environment e join security_layer_read s
      on s.environment_id=e.id and s.environment_revision=e.revision
    where e.tenant_id=${tenant} and e.id=${zone.environmentId}
      and ((s.layer='avnm' and s.resource_id=${vnet}) or s.resource_id=${subnet})
  `.execute(db);
  const applicability = view<AvnmApplicability>(
    rows.find((row) => row.layer === "avnm" && row.resource_id === subnet),
  );
  return {
    avnm: view<AdminLayerRule[]>(
      rows.find((row) => row.layer === "avnm" && row.resource_id === vnet),
    ),
    avnmApplicability:
      applicability.status === "complete"
        ? { status: applicability.facts, observedAt: applicability.observedAt }
        : { status: "unknown", observedAt: null },
    nic: view<NicLayerFacts>(rows.find((row) => row.layer === "nic")),
  };
}
