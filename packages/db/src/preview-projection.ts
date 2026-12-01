import {
  addressRange,
  addressUnion,
  firstOverlap,
  visibleAddressLists,
  type DraftPreview,
  type ResourceWrite,
  type WriteBarrier,
  type WriteEdge,
} from "@nsgfw/engine";
import { hasRole } from "@nsgfw/model/access";
import type { Zone } from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { isChangeSetAuthor } from "./change-sets.js";
import { visibleDraftEdits } from "./draft-visibility.js";
import { missingEditorScopes } from "./access.js";
import type { CoverageAccess } from "./coverage-access.js";
type Db = Kysely<Database>;
interface ScopedFlow {
  nics: readonly { environmentId: string; vnetId: string }[];
  witness: {
    source: string;
    destination: string;
    tags: readonly { nsgId: string }[];
  } | null;
}

/** A viewer sees a member-step flow only with every network interface and
 * both witness addresses in Scope. */
export function visibleMemberStepFlows<T extends ScopedFlow>(
  flows: readonly T[],
  access: Pick<CoverageAccess, "canReadZone">,
  hiddenPrefixes: readonly string[],
  resource: (id: string) => boolean,
): T[] {
  const hidden = addressUnion(hiddenPrefixes);
  return flows.flatMap((flow) =>
    flow.nics.every((nic) =>
      access.canReadZone({
        id: "",
        environmentId: nic.environmentId,
        vnetId: nic.vnetId,
      }),
    ) &&
    (!flow.witness ||
      [flow.witness.source, flow.witness.destination].every(
        (address) => !firstOverlap(addressRange(address), hidden),
      ))
      ? [
          {
            ...flow,
            witness: flow.witness && {
              ...flow.witness,
              tags: flow.witness.tags.filter((tag) => resource(tag.nsgId)),
            },
          },
        ]
      : [],
  );
}

export interface VnetPrefixes {
  vnetId: string;
  prefixes: readonly string[];
}

function rangesByVnet(list: readonly VnetPrefixes[]) {
  const prefixes = new Map<string, string[]>();
  for (const { vnetId, prefixes: values } of list) {
    const id = vnetId.toLowerCase();
    prefixes.set(id, [...(prefixes.get(id) ?? []), ...values]);
  }
  return new Map(
    [...prefixes].map(([id, values]) => [id, addressUnion(values)] as const),
  );
}

/** A viewer reads a network interface through the Zones of its VNet, or
 * through its VNet when none of its IPs lies in a Zone of that VNet they
 * cannot see. Address spaces of different VNets may overlap. A Managed ASG
 * write follows its VNet or a visible write that joins or leaves the ASG. */
export function visibleMemberWrites(
  writes: readonly ResourceWrite[],
  access: Pick<CoverageAccess, "canReadZone">,
  readablePrefixes: readonly VnetPrefixes[],
  hiddenPrefixes: readonly VnetPrefixes[],
) {
  const hidden = rangesByVnet(hiddenPrefixes);
  const readable = rangesByVnet(readablePrefixes);
  const inside = (ip: string, vnetId: string, ranges: typeof hidden) => {
    const scoped = ranges.get(vnetId.toLowerCase());
    return !!scoped && firstOverlap(addressRange(ip), scoped) !== undefined;
  };
  const vnet = (scope: { environmentId: string; vnetId: string }) =>
    access.canReadZone({ id: "", ...scope });
  const nics = writes.filter(
    ({ member }) =>
      member &&
      member.value.ips.every(
        (ip) => !inside(ip, member.value.vnetId, hidden),
      ) &&
      ((member.value.ips.length > 0 &&
        member.value.ips.every((ip) =>
          inside(ip, member.value.vnetId, readable),
        )) ||
        vnet(member.value)),
  );
  const joined = new Set(
    nics.flatMap(({ member }) =>
      [...(member?.join ?? []), ...(member?.leave ?? [])].map((asg) =>
        asg.toLowerCase(),
      ),
    ),
  );
  return new Set([
    ...nics,
    ...writes.filter(
      ({ asg, resourceId }) =>
        asg && (vnet(asg) || joined.has(resourceId.toLowerCase())),
    ),
  ]);
}

export async function projectPreview(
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
  const hiddenPrefixes: string[] = [],
    hiddenVnetPrefixes: VnetPrefixes[] = [],
    readableVnetPrefixes: VnetPrefixes[] = [];
  for (const { value } of rows) {
    if (!access.canReadZone(value)) {
      denied.add(value.subnetId.toLowerCase());
      denied.add(value.managedNsgId.toLowerCase());
      const prefixes = [...value.prefixes, ...value.settings.extraPrefixes];
      hiddenPrefixes.push(...prefixes);
      hiddenVnetPrefixes.push({ vnetId: value.vnetId, prefixes });
      continue;
    }
    readableVnetPrefixes.push({
      vnetId: value.vnetId,
      prefixes: value.prefixes,
    });
    zones.add(value.id);
    resources.add(value.subnetId.toLowerCase());
    resources.add(value.managedNsgId.toLowerCase());
  }
  for (const id of denied) resources.delete(id);
  if (denied.size) {
    const recorded = await sql<{
      id: string;
      prefixes: string[];
    }>`select lower(subnet->>'id') id,subnet->'prefixes' prefixes
      from version_translation t, lateral jsonb_array_elements(t.inventory->'subnets') subnet
      where t.version=${snapshot.version} and lower(subnet->>'id')=any(${[...denied]}::text[])
      union all select lower(f->>'id'),f#>'{value,prefixes}' from change_set s,lateral jsonb_array_elements(s.inventory_adopt->'facts') f
      where s.id=${setId} and f->>'kind'='subnet' and jsonb_typeof(f#>'{value,prefixes}')='array' and f->>'id'=any(${[...denied]}::text[])`.execute(
      db,
    );
    const subnetVnets = new Map(
      rows.map(({ value }) => [value.subnetId.toLowerCase(), value.vnetId]),
    );
    for (const row of recorded.rows) {
      hiddenPrefixes.push(...row.prefixes);
      const vnetId = subnetVnets.get(row.id);
      if (vnetId) hiddenVnetPrefixes.push({ vnetId, prefixes: row.prefixes });
    }
  }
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
  const readableRuleEdits = new Set(
    artifact.edits
      .filter((edit) => edit.kind === "rule" && visible.has(edit.revision))
      .map((edit) => edit.id),
  );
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
          .filter(({ note }) =>
            note.code === "insideFolder"
              ? readableRuleEdits.has(note.ruleId)
              : !("zoneId" in note) || zones.has(note.zoneId),
          );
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
  const readableMember = (m: import("@nsgfw/model").Workload) =>
    m.addresses.every(
      (c) =>
        resource(c.subnetId) ||
        (!denied.has(c.subnetId.toLowerCase()) &&
          access.canReadZone({
            id: "",
            environmentId: m.environmentId,
            vnetId: m.vnetId,
          })),
    );
  const { nsgs, addressLists } = visibleAddressLists(
    p.addressLists,
    p.nsgs.filter((n) => resource(n.managedNsgId)),
  );
  const preview = {
    ...(p.privateEndpoints && {
      privateEndpoints: p.privateEndpoints.filter(
        (change) =>
          (!("before" in change) || readableMember(change.before.member)) &&
          (!("after" in change) || readableMember(change.after.member)),
      ),
    }),
    ...(p.managedAsgs && {
      managedAsgs: p.managedAsgs.flatMap<
        NonNullable<typeof p.managedAsgs>[number]
      >((change) => {
        type Group = Extract<typeof change, { kind: "added" }>["after"];
        const visibleGroup = (g: Group) => ({
          ...g,
          members: g.members.filter(readableMember),
        });
        const before =
          "before" in change ? visibleGroup(change.before) : undefined;
        const after =
          "after" in change ? visibleGroup(change.after) : undefined;
        if (!before?.members.length && !after?.members.length) return [];
        if (before && after)
          return [{ kind: "changed" as const, before, after }];
        if (before) return [{ kind: "removed" as const, before }];
        return after ? [{ kind: "added" as const, after }] : [];
      }),
    }),
    nsgs,
    ...(addressLists && { addressLists }),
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
    const hidden = addressUnion(hiddenPrefixes);
    const members = visibleMemberWrites(
      artifact.plan.writes,
      access,
      readableVnetPrefixes,
      hiddenVnetPrefixes,
    );
    const writes = artifact.plan.writes.filter((w) =>
      w.member || w.asg ? members.has(w) : resource(w.resourceId),
    );
    const ids = new Set(writes.map((w) => w.id));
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
        // A Preview before migration 053 states every boundary as edges.
        barriers: (
          (artifact.plan.barriers as readonly WriteBarrier[] | undefined) ?? []
        ).flatMap((barrier) => {
          const before = barrier.before.filter((id) => ids.has(id)),
            after = barrier.after.filter((id) => ids.has(id));
          return before.length && after.length
            ? [{ ...barrier, before, after }]
            : [];
        }),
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
  if (artifact.reason === "memberSteps")
    return {
      ...artifact,
      edits,
      preview,
      flows: visibleMemberStepFlows(
        artifact.flows,
        access,
        hiddenPrefixes,
        resource,
      ),
    };
  if (!("resources" in artifact)) return { ...artifact, edits, preview };
  return {
    ...artifact,
    edits,
    preview,
    resources: artifact.resources.filter(resource),
  };
}

export async function reviewedProjection(
  trx: Db,
  tenant: string,
  id: string,
  setId: string,
  revision: number,
  result: DraftPreview,
  access: CoverageAccess,
) {
  let projection = access;
  if (
    !access.instance &&
    "preview" in result &&
    (await isChangeSetAuthor(trx, setId, id))
  ) {
    const submitted =
      await sql`select from change_set_submission where set_id=${setId} and revision=${revision} and not policy_pending`.execute(
        trx,
      );
    if (submitted.rows.length) {
      const affected = new Set(result.preview.affectedZoneIds);
      projection = {
        ...access,
        canReadZone: (zone) =>
          access.canReadZone(zone) || affected.has(zone.id),
      };
    }
  }
  return projectPreview(
    trx,
    projection,
    { tenant, id },
    setId,
    revision,
    result,
  );
}
