import { sql, type Kysely, type Selectable } from "kysely";
import type { DraftInput, ManagedNsg, NsgRule } from "@nsgfw/engine";
import type { Database } from "./index.js";

type Db = Kysely<Database>;
type Stored = NonNullable<DraftInput["stored"]>;
type Legacy = Selectable<Database["legacy_version_translation"]> & {
  engineVersion: string | null;
};
type Fact =
  | { kind: "legacy"; value: Legacy }
  | { kind: "stamp"; value: string | null }
  | { kind: "nsg"; id: string; value: Omit<ManagedNsg, "inbound" | "outbound"> }
  | {
      kind: "nsgRule";
      value: { nsg: string; direction: string; rule: NsgRule };
    }
  | { kind: "coverage"; value: NonNullable<Stored["placements"]>[number] }
  | { kind: "usage"; value: Stored["usage"][number] }
  | { kind: "inventoryFields"; value: string[] }
  | { kind: "inventory"; value: { field: string; entry: unknown } }
  | { kind: "setting"; value: readonly string[] | null };

// The view casts JSON priority to integer and sorts missing/JSON-null values last.
function priority(rule: { priority?: number | string | null } | null) {
  return rule?.priority == null ? Infinity : Number(rule.priority);
}

function fromView(row: Legacy) {
  return {
    internalAddressSpace: row.internal_address_space,
    stored: {
      engineVersion: row.engineVersion,
      inventory: row.inventory,
      nsgs: row.nsgs,
      usage: row.usage,
      ...(row.placements && { placements: row.placements }),
    },
  };
}
/** Legacy translation rows predate version_commit and have no engine stamp. */
async function readView(db: Db, version: number) {
  const engine = sql<
    string | null
  >`(select case when not translation_pending then engine_version end as engine_version from version_commit where number=${version})`;
  const row = await db
    .selectFrom("version_translation")
    .selectAll()
    .select(engine.as("engineVersion"))
    .where("version", "=", version)
    .executeTakeFirst();
  if (!row) return;
  return fromView(row);
}

async function canReadFacts(db: Db) {
  // Some upgraded installations granted only the view. Resolve access as the
  // current role on this connection without requiring new table grants.
  const {
    rows: [access],
  } = await sql<{ direct: boolean }>`select
    has_table_privilege('version_translation','SELECT') and
    has_table_privilege('legacy_version_translation','SELECT') and
    has_table_privilege('version_commit','SELECT') and
    has_table_privilege('version_fact','SELECT') as direct`.execute(db);
  return access?.direct === true;
}

export async function pinnedTranslation(db: Db, version: number) {
  if (!(await canReadFacts(db))) return readView(db, version);
  return readFacts(db, version);
}

type PinnedTranslation = Awaited<ReturnType<typeof readFacts>>;

const previewTranslationLifetimeMs = 60_000;
const previewTranslationMaxUnits = 128 * 1024 * 1024;

// Bound retained JSON by charging for both container entries and string data.
// Only the Preview worker receives the retained snapshot as read-only input.
function retainable(value: unknown, budget: { remaining: number }): boolean {
  budget.remaining -= 32 + (typeof value === "string" ? value.length * 2 : 0);
  if (budget.remaining < 0) return false;
  if (!value || typeof value !== "object") return true;
  for (const entry of Object.values(value))
    if (!retainable(entry, budget)) return false;
  return true;
}

// The retained value is JSON shared by subsequent drafts on this worker.
function freezeTranslation(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const entry of Object.values(value)) freezeTranslation(entry);
  Object.freeze(value);
}

/** One published translation per Preview worker. Drafts, provider observations,
 * and legacy views are always read from the current transaction. */
export function previewTranslationReader() {
  let cached:
    { key: string; translation: NonNullable<PinnedTranslation> } | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    expiry = undefined;
    cached = undefined;
  }
  return async (db: Db, tenant: string, version: number) => {
    if (!(await canReadFacts(db))) {
      clear();
      return readView(db, version);
    }
    if (!db.isTransaction) {
      clear();
      return readFacts(db, version);
    }
    // Referencing the fact table locks it for this transaction. LIMIT 0 keeps
    // the permission probe independent of the number of published facts.
    const {
      rows: [access],
    } = await sql<{ retain: boolean }>`select
      has_column_privilege('nsgfw_instance','id','SELECT') and
      has_table_privilege('instance_recovery','SELECT') and
      not pg_catalog.row_security_active('version_fact'::regclass) as retain
      where not exists (select 1 from version_fact limit 0)`.execute(db);
    if (!access?.retain) {
      clear();
      return readFacts(db, version);
    }
    const {
      rows: [identity],
    } = await sql<{ key: string }>`select
      jsonb_build_array(
        current_database(),current_schema(),current_user,pg_postmaster_start_time(),
        pg_relation_filenode('version_fact'),i.id,r.handled_markers,c.number,c.set_id,c.edit_token
      )::text as key
      from version_commit c cross join nsgfw_instance i cross join instance_recovery r
      where c.number=${version} and not c.translation_pending and r.since is null and not r.check_pending and not r.identity_pending
        and not exists(select from legacy_version_translation where version=${version})`.execute(
      db,
    );
    const key = identity && JSON.stringify([tenant, identity.key]);
    if (key && cached?.key === key) {
      // Reuse extends retention. The identity key is checked on every read.
      expiry?.refresh();
      return cached.translation;
    }
    clear();
    const translation = await readFacts(db, version);
    if (
      key &&
      translation &&
      translation.stored.engineVersion != null &&
      retainable(translation, { remaining: previewTranslationMaxUnits })
    ) {
      freezeTranslation(translation);
      cached = { key, translation };
      expiry = setTimeout(clear, previewTranslationLifetimeMs).unref();
    }
    return translation;
  };
}

async function readFacts(db: Db, version: number) {
  // All data, including the commit stamp, comes from one statement snapshot.
  // Let PostgreSQL order identifiers using the same collations as schema 009.
  // Rules need only a local priority sort within their owning NSG/direction.
  const { rows } = await sql<Fact>`with legacy as (
      select * from legacy_version_translation where version=${version}
    ), stamp as (
      select case when not translation_pending then engine_version end as engine_version from version_commit where number=${version}
    ), modern as (
      select * from stamp where not exists(select from legacy)
    )
    select kind,id,value from (
      select 'legacy' as kind,null::text as id,to_jsonb(l) || jsonb_build_object(
        'engineVersion',(select engine_version from stamp)) as value from legacy l
      union all select 'stamp',null,to_jsonb(engine_version) from modern
      union all select f.kind, case when f.kind in ('inventory','nsg','coverage','usage') then f.id end,f.value from version_fact f where exists(select from modern)
        and f.first_version<=${version} and (f.end_version is null or f.end_version>${version})
        and (f.kind in ('nsg','nsgRule','usage','coverage','inventoryFields','inventory')
          or (f.kind,f.id)=('setting','internalAddressSpace'))
    ) data order by
      case when kind in ('nsg','usage','coverage') then id end,
      case when kind='inventory' then id end collate "C"`.execute(db);

  let engineVersion: string | null | undefined;
  let internalAddressSpace: readonly string[] | null = null;
  const nsgs = new Map<string, ManagedNsg>();
  const usage: Stored["usage"][number][] = [];
  const placements: NonNullable<Stored["placements"]>[number][] = [];
  const fields = new Set<string>();
  const entries = new Map<string, unknown[]>();
  for (const fact of rows) {
    switch (fact.kind) {
      case "legacy":
        return fromView(fact.value);
      case "stamp":
        engineVersion = fact.value;
        break;
      case "setting":
        internalAddressSpace = fact.value;
        break;
      case "nsg":
        nsgs.set(fact.id, { ...fact.value, inbound: [], outbound: [] });
        break;
      case "usage":
        usage.push(fact.value);
        break;
      case "coverage":
        placements.push(fact.value);
        break;
      case "inventoryFields":
        for (const field of fact.value) fields.add(field);
        break;
      case "inventory": {
        const { field, entry } = fact.value;
        const list = entries.get(field);
        if (list) list.push(entry);
        else entries.set(field, [entry]);
        break;
      }
    }
  }
  if (engineVersion === undefined) return;
  for (const fact of rows) {
    if (fact.kind === "nsgRule") {
      const { nsg, direction, rule } = fact.value;
      if (direction === "inbound" || direction === "outbound")
        nsgs.get(nsg)?.[direction].push(rule);
    }
  }
  for (const nsg of nsgs.values()) {
    nsg.inbound.sort((a, b) => priority(a) - priority(b));
    nsg.outbound.sort((a, b) => priority(a) - priority(b));
  }
  // Only declared inventory fields exist in a Version; declared empty
  // collections differ from absent collections in older Versions.
  const inventory = Object.fromEntries(
    Array.from(fields, (field) => [field, entries.get(field) ?? []]),
  ) as unknown as Stored["inventory"];
  return {
    internalAddressSpace,
    stored: {
      engineVersion,
      inventory,
      nsgs: [...nsgs.values()],
      usage,
      placements,
    },
  };
}

type WorkspaceFacts = Pick<Legacy, "inventory" | "internal_address_space">;

/** Rule edits only need placement inventory and the internal address space. */
export async function pinnedWorkspaceFacts(db: Db, version: number) {
  if (!(await canReadFacts(db))) {
    return db
      .selectFrom("version_translation")
      .select(["inventory", "internal_address_space"])
      .where("version", "=", version)
      .executeTakeFirst();
  }
  // Keep the wide NSG/rule/coverage rows out of the materialized input. The
  // fields table declares which empty arrays were actually present at capture.
  const result = await sql<WorkspaceFacts>`with legacy as (
    select inventory,internal_address_space from legacy_version_translation where version=${version}
  ), facts as materialized (
    select kind,id,value from version_fact where first_version<=${version}
      and (end_version is null or end_version>${version})
      and (kind in ('inventory','inventoryFields') or (kind,id)=('setting','internalAddressSpace'))
  ), entries as (
    select value->>'field' field,jsonb_agg(value->'entry' order by id collate "C") items
    from facts where kind='inventory' group by 1
  )
  select * from legacy union all
  select (select coalesce(jsonb_object_agg(name,coalesce(items,'[]'::jsonb)),'{}'::jsonb)
    from facts f cross join lateral jsonb_array_elements_text(f.value) fields(name)
    left join entries on field=name where f.kind='inventoryFields') inventory,
    (select value from facts where kind='setting') internal_address_space
  from version_commit where number=${version} and not exists(select from legacy)`.execute(
    db,
  );
  return result.rows[0];
}
