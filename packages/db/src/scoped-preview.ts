import { folderOperations } from "./folder-layout.js";
import { isDeepStrictEqual } from "node:util";
import { approvalRequirements } from "./approval-review.js";
import {
  translateDraft,
  addressRange,
  addressUnion,
  firstOverlap,
  previewSummary,
  type DraftPreview,
  type WriteEdge,
} from "@nsgfw/engine";
import { hasRole } from "@nsgfw/model/access";
import { type Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import { createHash } from "node:crypto";

import { isChangeSetAuthor } from "./change-sets.js";
import { visibleDraftEdits } from "./draft-visibility.js";
import { readConflicts } from "./conflict-resolution.js";
import { missingEditorScopes, type AccessActor } from "./access.js";
import { scopedRead, type CoverageAccess } from "./coverage-access.js";
import {
  currentPreview,
  readDraftPreview,
  loadPreviewSource,
  materializePreview,
} from "./draft-previews.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;

async function projectPreview(
  db: Db,
  access: CoverageAccess,
  owner: { tenant: string; id: string },
  setId: string,
  revision: number,
  artifact: DraftPreview,
): Promise<DraftPreview> {
  if (
    "imports" in artifact &&
    artifact.imports.length &&
    !hasRole(access.grants, "editor", ["instance"])
  ) {
    const missing = await missingEditorScopes(
      db,
      owner.tenant,
      access.grants,
      artifact.imports.map((i) => i.zoneId),
      { setId, revision },
    );
    artifact = {
      ...artifact,
      imports: artifact.imports.map((entry) => ({
        ...entry,
        canResolve: !missing.includes("zone:" + entry.zoneId),
      })),
    };
  }
  if (access.instance) return artifact;
  // Include both sides of a removal or replacement when mapping resource IDs.
  const {
    rows: [snapshot],
  } = await sql<{
    version: number;
  }>`select coalesce((p.summary->>'readBaseVersion')::integer,
    case when s.revision=${revision} then s.base_version else (
      select max(c.number) from version_commit c where c.number<=s.base_version and c.committed_at<=p.computed_at
    ) end,0) as version from change_set s join change_set_preview p on p.set_id=s.id and p.revision=${revision}
    where s.id=${setId}`.execute(db);
  if (!snapshot) throw new Error("Missing stored Preview revision");
  const { rows } = await sql<{
    value: Zone;
  }>`select v.value from rule_base_value v where v.kind='zone'
    and v.first_version<=${snapshot.version} and (v.end_version is null or v.end_version>${snapshot.version})
    union all select value from zone_operation where set_id=${setId} and revision<=${revision}
    union all select operation->'value' from superseded_operation where set_id=${setId} and kind='zone'
      and revision<=${revision} and superseded_at_revision>${revision}`.execute(
    db,
  );
  const zones = new Set<string>(),
    resources = new Set<string>(),
    denied = new Set<string>();
  const hiddenPrefixes: string[] = [];
  for (const { value } of rows) {
    if (!access.canReadZone(value)) {
      denied.add(value.subnetId.toLowerCase());
      denied.add(value.managedNsgId.toLowerCase());
      hiddenPrefixes.push(...value.prefixes, ...value.settings.extraPrefixes);
      continue;
    }
    zones.add(value.id);
    resources.add(value.subnetId.toLowerCase());
    resources.add(value.managedNsgId.toLowerCase());
  }
  for (const id of denied) resources.delete(id);
  if (denied.size) {
    const recorded = await sql<{
      prefixes: string[];
    }>`select subnet->'prefixes' prefixes
      from version_translation t, lateral jsonb_array_elements(t.inventory->'subnets') subnet
      where t.version=${snapshot.version} and lower(subnet->>'id')=any(${[...denied]}::text[])
      union all select f#>'{value,prefixes}' from change_set s,lateral jsonb_array_elements(s.inventory_adopt->'facts') f
      where s.id=${setId} and f->>'kind'='subnet' and jsonb_typeof(f#>'{value,prefixes}')='array' and f->>'id'=any(${[...denied]}::text[])`.execute(
      db,
    );
    for (const row of recorded.rows) hiddenPrefixes.push(...row.prefixes);
  }
  const swappedSources = new Map<string, string>();
  if ("imports" in artifact) {
    const imports = artifact.imports
      .filter((entry) => zones.has(entry.zoneId))
      .map((entry) => {
        if (entry.disposition === "swap") {
          const zone = rows.find((z) => z.value.id === entry.zoneId)?.value;
          if (zone)
            swappedSources.set(
              zone.subnetId.toLowerCase(),
              entry.nsgId.toLowerCase(),
            );
        }
        const visibleNotes = entry.notes
          .map((note, index) => ({ note, index }))
          .filter(({ note }) => !("zoneId" in note) || zones.has(note.zoneId));
        const noteIndices = visibleNotes.map((n) => n.index);
        return {
          ...entry,
          notes: visibleNotes.map((n) => n.note),
          noteIndices,
          acknowledgments: entry.acknowledgments.filter((ack) =>
            noteIndices.includes(ack.index),
          ),
        };
      });
    artifact = { ...artifact, imports };
  }
  const resource = (id: string) => resources.has(id.toLowerCase());
  const { visible, readableZoneEdits } = await visibleDraftEdits(
    db,
    access,
    owner,
    {
      id: setId,
      base_version: snapshot.version,
      revision,
    },
  );
  const edits = artifact.edits
    .filter((e) => e.kind === "inventory" || visible.has(e.revision))
    .map((e) => {
      if (e.pins && !readableZoneEdits.has(e.revision)) {
        return {
          id: e.id,
          revision: e.revision,
          name: e.name,
          kind: e.kind,
          verb: e.verb,
        };
      }
      return e;
    });
  if (
    artifact.status === "blocked" &&
    (artifact.reason === "validation" || artifact.reason === "invalidInputs")
  ) {
    if (artifact.reason === "validation")
      return {
        ...artifact,
        edits,
        findings: artifact.findings.filter((f) => resource(f.managedNsgId)),
      };
    return { ...artifact, edits };
  }
  const p = artifact.preview;
  const preview = {
    nsgs: p.nsgs.filter((n) => resource(n.managedNsgId)),
    affectedZoneIds: p.affectedZoneIds.filter((id) => zones.has(id)),
    usage: p.usage.filter((u) => resource(u.managedNsgId)),
    associations: p.associations.filter(
      (c) =>
        (!("before" in c) ||
          (resource(c.before.subnetId) &&
            (resource(c.before.managedNsgId) ||
              swappedSources.get(c.before.subnetId.toLowerCase()) ===
                c.before.managedNsgId.toLowerCase()))) &&
        (!("after" in c) ||
          (resource(c.after.subnetId) && resource(c.after.managedNsgId))),
    ),
  };
  function edges(
    list: readonly WriteEdge[],
    permitted: (id: string) => boolean,
  ) {
    return list
      .filter((e) => permitted(e.before) && permitted(e.after))
      .map((e) => ({
        ...e,
        crossings: e.crossings.filter(
          (c) => zones.has(c.sourceZone) && zones.has(c.destinationZone),
        ),
      }));
  }
  if (artifact.status === "ready") {
    const writes = artifact.plan.writes.filter((w) => resource(w.resourceId));
    const ids = new Set(writes.map((w) => w.id));
    const hidden = addressUnion(hiddenPrefixes);
    return {
      ...artifact,
      ...(artifact.toolPaths && {
        toolPaths: {
          ...artifact.toolPaths,
          results: artifact.toolPaths.results.filter(({ path }) =>
            [path.source, path.destination].every((endpoint) =>
              endpoint.managedNsgId
                ? resource(endpoint.managedNsgId)
                : !firstOverlap(addressRange(endpoint.address), hidden),
            ),
          ),
        },
      }),
      edits,
      preview,
      plan: {
        writes,
        edges: edges(artifact.plan.edges, (id) => ids.has(id)),
        steps: artifact.plan.steps
          .map((s) => s.filter((id) => ids.has(id)))
          .filter((s) => s.length),
      },
    };
  }
  if (artifact.reason === "notOrderable") {
    const ids = new Set(
      [...resources].flatMap((id) => ["nsg:" + id, "subnet:" + id]),
    );
    return {
      ...artifact,
      edits,
      preview,
      cycle: edges(artifact.cycle, (id) => ids.has(id)),
    };
  }
  if (!("resources" in artifact)) return { ...artifact, edits, preview };
  return {
    ...artifact,
    edits,
    preview,
    resources: artifact.resources.filter(resource),
  };
}

export function personalPreview(
  db: Db,
  tenant: string,
  actor: AccessActor,
  setId: string,
  revision: number,
) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    let row = await readDraftPreview(
      trx,
      tenant,
      actor.id,
      setId,
      revision,
      hasRole(access.grants, "editor"),
    );
    if (!row && hasRole(access.grants, "approver")) {
      const submission = await sql<{
        id: string;
        revision: number;
        result: DraftPreview;
      }>`select s.id,s.revision,p.result from change_set s join change_set_submission u on u.set_id=s.id and u.revision=s.revision and not u.policy_pending
        join change_set_preview p on p.set_id=s.id and p.revision=s.revision where s.id=${setId} and s.tenant_id=${tenant} and not s.discarded and s.revision=${revision} and p.result is not null and not exists(select from version_commit where set_id=s.id)`.execute(
        trx,
      );
      const submitted = submission.rows[0];
      if (submitted) {
        const source = await loadPreviewSource(trx, {
          set_id: setId,
          revision,
        });
        if (source) {
          const draft = materializePreview(source);
          const requirements = await approvalRequirements(
            trx,
            tenant,
            draft,
            translateDraft(draft),
          );
          if (
            requirements.some(
              (r) =>
                r.level !== "none" &&
                hasRole(access.grants, "approver", r.path),
            )
          )
            row = submitted;
        }
      }
    }
    if (!row) return;
    let projection = access;
    if (
      !access.instance &&
      row.result &&
      "preview" in row.result &&
      (await isChangeSetAuthor(trx, setId, actor.id))
    ) {
      const submitted =
        await sql`select from change_set_submission where set_id=${setId} and revision=${revision} and not policy_pending`.execute(
          trx,
        );
      if (submitted.rows.length) {
        const affected = new Set(row.result.preview.affectedZoneIds);
        projection = {
          ...access,
          canReadZone: (zone) =>
            access.canReadZone(zone) || affected.has(zone.id),
        };
      }
    }
    const prior = await sql<{
      scope: string;
      revision: number;
      artifact: object;
    }>`select distinct on(a.scope) a.scope,a.revision,a.artifact-'handoverConfirmationId' as artifact from change_set_approval a
      join change_set_submission u on u.set_id=a.set_id and u.revision=${revision} and not u.policy_pending
      where a.set_id=${setId} and a.revision<${revision} and a.invalidated_at is not null order by a.scope,a.approved_at desc,a.id desc`.execute(
      trx,
    );
    const changes = [];
    if (prior.rows.length) {
      const source = await loadPreviewSource(trx, { set_id: setId, revision });
      if (source) {
        const draft = materializePreview(source),
          requirements = await approvalRequirements(
            trx,
            tenant,
            draft,
            translateDraft(draft),
          );
        for (const r of requirements) {
          const previous = prior.rows.find((a) => a.scope === r.scope);
          if (
            !previous ||
            !hasRole(access.grants, "viewer", r.path) ||
            isDeepStrictEqual(
              previous.artifact,
              JSON.parse(JSON.stringify(r.artifact)),
            )
          )
            continue;
          changes.push({
            scope: r.scope,
            revision: previous.revision,
            before: previous.artifact,
            after: r.artifact,
          });
        }
      }
    }
    return {
      openAdoptZones: (
        await sql<{
          id: string;
          value: import("@nsgfw/model").Zone;
        }>`select distinct z.id,z.value from change_set s join inventory_poll p on p.current_adopt=s.id join rule_base_value z
        on z.kind='zone' and z.end_version is null and (s.inventory_adopt->'zones') ? z.id
        where s.tenant_id=${tenant} and not s.discarded and not exists(select from version_commit c where c.set_id=s.id) order by z.id`.execute(
          trx,
        )
      ).rows
        .filter((z) => access.canReadZone(z.value))
        .map((z) => ({ id: z.id, name: z.value.name })),
      ...(changes.length && { approvalChanges: changes }),
      setId,
      revision,
      artifact:
        row.result &&
        (await projectPreview(
          trx,
          projection,
          { tenant, id: actor.id },
          setId,
          revision,
          row.result,
        )),
    };
  });
}

export function personalPreviewSummary(
  db: Db,
  tenant: string,
  actor: AccessActor,
) {
  return scopedRead(db, tenant, actor, "viewer", async (trx, access) => {
    const current = await currentPreview(
      trx,
      tenant,
      actor.id,
      hasRole(access.grants, "editor"),
    );
    if (!current) return null;
    const row =
      current.summary && !hasRole(access.grants, "editor", ["instance"])
        ? await readDraftPreview(
            trx,
            tenant,
            actor.id,
            current.setId,
            current.revision,
            hasRole(access.grants, "editor"),
          )
        : null;
    const missing =
      current.affectedZoneIds &&
      (await missingEditorScopes(
        trx,
        tenant,
        access.grants,
        [
          ...new Set([
            ...current.affectedZoneIds,
            ...(row?.result && "imports" in row.result
              ? row.result.imports.map((entry) => entry.zoneId)
              : []),
          ]),
        ],
        current,
      ));
    if (missing?.length) {
      const source = await loadPreviewSource(trx, {
        set_id: current.setId,
        revision: current.revision,
      });
      if (source) {
        const draft = materializePreview(source);
        const required = await approvalRequirements(
          trx,
          tenant,
          draft,
          translateDraft(draft),
        );
        missing.splice(
          0,
          missing.length,
          ...required
            .filter(
              (r) =>
                r.level === "none" && !hasRole(access.grants, "editor", r.path),
            )
            .map((r) => r.scope),
        );
      }
    }
    const approval = (
      await sql<{ revision: number | null }>`select min(a.revision) as revision
      from change_set_approval a join change_set_submission s using(set_id)
      where a.set_id=${current.setId} and a.invalidated_at is null and s.revision=${current.revision}
        and a.revision < s.revision`.execute(trx)
    ).rows[0]?.revision;
    const folderEdits =
      approval == null
        ? []
        : (await folderOperations(trx, current.setId, current.revision)).filter(
            (op) => op.revision > approval,
          );
    const visible =
      folderEdits.length && !access.instance
        ? (
            await visibleDraftEdits(
              trx,
              access,
              { tenant, id: actor.id },
              {
                id: current.setId,
                base_version: current.base,
                revision: current.revision,
              },
            )
          ).visible
        : undefined;
    const result = {
      ...current,
      ...(folderEdits.length && {
        folderEditsSinceApproval: folderEdits
          .filter((op) => !visible || visible.has(op.revision))
          .map(({ revision, verb, name }) => ({ revision, verb, name })),
      }),
      ...(missing && { missingEditorScopes: missing }),
    };
    if (access.instance) return result;
    const conflicts = current.conflicts
      ? ((await readConflicts(trx, { tenant, id: actor.id }, access))?.conflicts
          .length ?? 0)
      : 0;
    const scoped = {
      ...result,
      scoped: true,
      conflicts,
      restrictedConflicts: conflicts < current.conflicts,
    };
    if (!current.summary) return { ...scoped, editCount: null };
    if (!row?.result) return null;
    const artifact = await projectPreview(
      trx,
      access,
      { tenant, id: actor.id },
      current.setId,
      current.revision,
      row.result,
    );
    // Changes to grants can change the projected artifact at the same draft revision.
    const reviewKey = createHash("sha256")
      .update(JSON.stringify(artifact))
      .digest("base64url");
    return {
      ...scoped,
      reviewKey,
      editCount: artifact.edits.length,
      affectedZoneIds:
        "preview" in artifact ? artifact.preview.affectedZoneIds : null,
      summary: previewSummary(artifact),
    };
  });
}
