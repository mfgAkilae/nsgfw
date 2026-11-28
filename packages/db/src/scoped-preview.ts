import { previewSummary, type DraftPreview, type WriteEdge } from "@nsgfw/engine";
import { type Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import { missingEditorScopes, type AccessActor } from "./access.js";
import { scopedRead, type CoverageAccess } from "./coverage-access.js";
import { currentPreview, readDraftPreview } from "./draft-previews.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;

async function projectPreview(db: Db, access: CoverageAccess, setId: string, revision: number, artifact: DraftPreview): Promise<DraftPreview> {
  if (access.instance) return artifact;
  // Include both sides of a removal or replacement when mapping resource IDs.
  const { rows } = await sql<{ value: Zone }>`select v.value from change_set s join rule_base_value v on v.kind='zone'
    and v.first_version<=s.base_version and (v.end_version is null or v.end_version>s.base_version)
    where s.id=${setId} union all select value from zone_operation where set_id=${setId} and revision<=${revision}`.execute(db);
  const zones = new Set<string>(), resources = new Set<string>();
  for (const {value} of rows) {
    if (!access.canReadZone(value)) continue;
    zones.add(value.id);
    resources.add(value.subnetId.toLowerCase());
    resources.add(value.managedNsgId.toLowerCase());
  }
  const resource = (id: string) => resources.has(id.toLowerCase());
  const edits = artifact.edits.map(e => {
    if (e.pins && !zones.has(e.id)) {
      return { id: e.id, revision: e.revision, name: e.name, kind: e.kind, verb: e.verb };
    }
    return e;
  });
  if (artifact.status === "blocked" && (artifact.reason === "validation" || artifact.reason === "invalidInputs")) {
    if (artifact.reason === "validation") return { ...artifact, edits, findings: artifact.findings.filter(f => resource(f.managedNsgId)) };
    return { ...artifact, edits };
  }
  const p = artifact.preview;
  const preview = {
    nsgs: p.nsgs.filter(n => resource(n.managedNsgId)),
    affectedZoneIds: p.affectedZoneIds.filter(id => zones.has(id)),
    usage: p.usage.filter(u => resource(u.managedNsgId)),
    associations: p.associations.filter(c =>
      (!("before" in c) || (resource(c.before.subnetId) && resource(c.before.managedNsgId))) &&
      (!("after" in c) || (resource(c.after.subnetId) && resource(c.after.managedNsgId)))),
  };
  function edges(list: readonly WriteEdge[], permitted: (id:string) => boolean) {
    return list.filter(e => permitted(e.before) && permitted(e.after)).map(e => ({
      ...e, crossings: e.crossings.filter(c => zones.has(c.sourceZone) && zones.has(c.destinationZone)),
    }));
  }
  if (artifact.status === "ready") {
    const writes = artifact.plan.writes.filter(w => resource(w.resourceId));
    const ids = new Set(writes.map(w => w.id));
    return { ...artifact, edits, preview, plan: { writes,
      edges: edges(artifact.plan.edges, id => ids.has(id)),
      steps: artifact.plan.steps.map(s => s.filter(id => ids.has(id))).filter(s => s.length),
    } };
  }
  if (artifact.reason === "notOrderable") {
    const ids = new Set([...resources].flatMap(id => ["nsg:"+id,"subnet:"+id]));
    return { ...artifact, edits, preview, cycle: edges(artifact.cycle, id => ids.has(id)) };
  }
  return { ...artifact, edits, preview, resources: artifact.resources.filter(resource) };
}

export function personalPreview(db: Db, tenant: string, actor: AccessActor, setId: string, revision: number) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    const row = await readDraftPreview(trx, tenant, actor.id, setId, revision);
    if (!row) return;
    return { setId, revision, artifact: row.result && await projectPreview(trx, access, setId, revision, row.result) };
  });
}

export function personalPreviewSummary(db: Db, tenant: string, actor: AccessActor) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    const current = await currentPreview(trx, tenant, actor.id);
    if (!current) return null;
    const missing = current.affectedZoneIds && await missingEditorScopes(trx, tenant, access.grants, current.affectedZoneIds, current);
    const result = { ...current, ...(missing && {missingEditorScopes: missing}) };
    if (access.instance || !current.summary) return result;
    const row = await readDraftPreview(trx, tenant, actor.id, current.setId, current.revision);
    if (!row?.result) return null;
    const artifact = await projectPreview(trx, access, current.setId, current.revision, row.result);
    return { ...result, scoped: true, affectedZoneIds: "preview" in artifact ? artifact.preview.affectedZoneIds : null, summary: previewSummary(artifact) };
  });
}
