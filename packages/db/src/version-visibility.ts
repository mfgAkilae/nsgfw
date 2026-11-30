import { readableWorkload } from "./managed-asg.js";
import type { Workload } from "@nsgfw/model";
import { defaultInternalAddressSpace } from "@nsgfw/model";
import { readableRules } from "@nsgfw/engine";
import type { Kysely } from "kysely";
import type { Database } from "./index.js";
import { baseline } from "./rule-edits.js";
import { pinnedInventory } from "./zone-onboarding.js";
import { authoredRules, type CoverageAccess } from "./coverage-access.js";
import { versionEntities, type VersionValue } from "./version-values.js";

export async function versionVisibility(
  db: Kysely<Database>,
  access: CoverageAccess,
  tenant: string,
  actor: string,
  version: number,
) {
  const base = await baseline(db, version);
  const stored = await db
    .selectFrom("version_translation")
    .select(["inventory", "internal_address_space"])
    .where("version", "=", version)
    .executeTakeFirst();
  const zones = base.zones.filter(access.canReadZone);
  const ids = new Set(zones.map((z) => z.id));
  const nsgs = new Set(zones.map((z) => z.managedNsgId.toLowerCase()));
  const subnets = new Set(zones.map((z) => z.subnetId.toLowerCase()));
  const vnets = new Set(zones.map((z) => z.vnetId.toLowerCase()));
  const { visible } = readableRules(
    {
      ...base,
      internalAddressSpace: [
        ...(stored?.internal_address_space ?? defaultInternalAddressSpace),
      ],
    },
    pinnedInventory(stored?.inventory, base.zones, []),
    ids,
    await authoredRules(db, tenant, actor, version),
    new Set(),
  );
  const placements = await versionEntities(db, version)
    .where("kind", "=", "placement")
    .execute();
  const occupiedFolders = new Set<string>(),
    visibleFolders = new Set<string>();
  for (const p of placements) {
    if (p.kind !== "placement" || !p.value.folderId) continue;
    occupiedFolders.add(p.value.folderId);
    if (visible.has(p.id)) visibleFolders.add(p.value.folderId);
  }
  return {
    rules: visible,
    zones: ids,
    allows({ kind, id, value }: VersionValue) {
      if (
        kind === "address" &&
        value &&
        typeof value === "object" &&
        "workloads" in value &&
        Array.isArray(value.workloads)
      )
        return (value.workloads as Workload[]).every((w) =>
          readableWorkload(w, base.zones, access),
        );
      if (["address", "service", "serviceGroup"].includes(kind)) return true;
      if (kind === "folder")
        return !occupiedFolders.has(id) || visibleFolders.has(id);
      if (kind === "rule" || kind === "placement") return visible.has(id);
      if (kind === "zone" || kind === "coverage") return ids.has(id);
      if (kind === "nsg" || kind === "usage") return nsgs.has(id.toLowerCase());
      if (!value || typeof value !== "object") return false;
      if (kind === "nsgRule" && "nsg" in value)
        return nsgs.has(String(value.nsg).toLowerCase());
      if (kind === "inventory" && "field" in value && "entry" in value) {
        const entry = value.entry;
        if (entry && typeof entry === "object" && "id" in entry) {
          const key = String(entry.id).toLowerCase();
          return (
            (value.field === "subnets" && subnets.has(key)) ||
            (value.field === "vnets" && vnets.has(key))
          );
        }
      }
      return false;
    },
  };
}
