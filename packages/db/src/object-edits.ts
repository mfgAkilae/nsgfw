import { isDeepStrictEqual } from "node:util";
import {
  validateRuleBase,
  validateRuleBaseWithCheckedZones,
  zoneSchema,
  type RuleBase,
  type Zone,
} from "@nsgfw/model";
import type { ObservedExternalAsg } from "@nsgfw/model/inventory";
import type { ColumnType, JSONColumnType } from "kysely";
import { isFrozenJson } from "./retained-json.js";

export type Collection = "addresses" | "services" | "serviceGroups";
export type LibraryObject = RuleBase[Collection][number];
type Base = Omit<RuleBase, "internalAddressSpace">;
export interface ServiceTag {
  name: string;
  prefixes: string[];
}
export interface ObjectTables {
  object_operation: {
    set_id: string;
    revision: number;
    object_id: string;
    asg_pin: ColumnType<
      ObservedExternalAsg | null,
      string | null | undefined,
      never
    >;
    author_tenant: string;
    author_id: string;
    kind: Collection;
    verb: "create" | "edit" | "delete";
    value: ColumnType<LibraryObject | null, string | null, never>;
  };
  service_tag_catalog: {
    region: string;
    refreshed_at: Date;
    names: string[];
    tags: JSONColumnType<ServiceTag[]>;
  };
}
export interface ObjectEdit {
  verb: "object";
  action: "create" | "edit" | "delete";
  id: string;
  collection: Collection;
  value?: unknown;
}

export function applyObject(
  base: Base,
  kind: Collection,
  id: string,
  value: LibraryObject | null,
) {
  const rows: LibraryObject[] = base[kind];
  const index = rows.findIndex((row) => row.id === id);
  if (value === null) {
    if (index >= 0) rows.splice(index, 1);
  } else if (index < 0) rows.push(value);
  else rows[index] = value;
}

// A deeply frozen Zone cannot change, so its zoneSchema result holds.
const checkedZones = new WeakSet<Zone>(),
  rejectedZones = new WeakSet<Zone>();
function checkedZone(zone: Zone) {
  if (checkedZones.has(zone)) return true;
  if (rejectedZones.has(zone) || !isFrozenJson(zone)) return false;
  const result = zoneSchema.safeParse(zone);
  const checked = result.success && isDeepStrictEqual(result.data, zone);
  (checked ? checkedZones : rejectedZones).add(zone);
  return checked;
}

export function prepareObject(
  base: Base,
  edit: ObjectEdit,
  serviceTags: readonly string[],
) {
  const existing = base[edit.collection].find((o) => o.id === edit.id);
  if (existing && edit.action === "create") return { status: 409 } as const;
  if (!existing && edit.action !== "create") return { status: 404 } as const;
  if (edit.action === "delete") {
    const usedBy = [
      ...base.rules
        .filter((r) =>
          [...r.source, ...r.destination, ...r.service].includes(edit.id),
        )
        .map((r) => ({ kind: "rule", id: r.id, name: r.name })),
      ...[...base.addresses, ...base.serviceGroups]
        .filter((o) => "members" in o && o.members.includes(edit.id))
        .map((o) => ({ kind: o.kind, id: o.id, name: o.name })),
    ];
    if (usedBy.length) return { status: 422, body: { usedBy } } as const;
    return { status: 200, value: null } as const;
  }
  const candidate = base[edit.collection].filter((o) => o.id !== edit.id);
  const input = { ...base, [edit.collection]: [...candidate, edit.value] };
  const result = base.zones.every(checkedZone)
    ? validateRuleBaseWithCheckedZones(input)
    : validateRuleBase(input);
  if (!result.ok)
    return { status: 422, body: { errors: result.errors } } as const;
  const value = result.data[edit.collection].at(-1);
  if (!value || value.id !== edit.id)
    return {
      status: 422,
      body: { errors: [{ code: "invalidField", params: { path: ["id"] } }] },
    } as const;
  if (
    value.kind === "serviceTag" &&
    !(existing?.kind === "serviceTag" && existing.tag === value.tag) &&
    !serviceTags.includes(value.tag)
  ) {
    return {
      status: 422,
      body: {
        errors: [
          {
            code: "unknownReference",
            params: { path: ["tag"], value: value.tag },
          },
        ],
      },
    } as const;
  }
  return {
    status: 200,
    value,
    unchanged: isDeepStrictEqual(existing, value),
  } as const;
}
