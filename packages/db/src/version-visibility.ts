import { defaultInternalAddressSpace } from "@nsgfw/model";
import { readableRules } from "@nsgfw/engine";
import type { Kysely } from "kysely";
import type { Database } from "./index.js";
import { baseline } from "./rule-edits.js";
import { pinnedInventory } from "./zone-onboarding.js";
import { authoredRules, type CoverageAccess } from "./coverage-access.js";
import type { VersionValue } from "./version-values.js";

export async function versionVisibility(db: Kysely<Database>, access: CoverageAccess, tenant: string, actor: string, version: number) {
  const base = await baseline(db, version);
  const stored = await db.selectFrom("version_translation").select("inventory").where("version","=",version).executeTakeFirst();
  const zones = base.zones.filter(access.canReadZone);
  const ids = new Set(zones.map(z => z.id));
  const nsgs = new Set(zones.map(z => z.managedNsgId.toLowerCase()));
  const subnets = new Set(zones.map(z => z.subnetId.toLowerCase()));
  const vnets = new Set(zones.map(z => z.vnetId.toLowerCase()));
  const { visible } = readableRules({...base, internalAddressSpace: [...defaultInternalAddressSpace]},
    pinnedInventory(stored?.inventory, base.zones, []), ids, await authoredRules(db,tenant,actor,version), new Set());
  return {
    rules: visible,
    zones: ids,
    allows({kind, id, value}: VersionValue) {
      if (["address","service","serviceGroup","folder"].includes(kind)) return true;
      if (kind === "rule" || kind === "placement") return visible.has(id);
      if (kind === "zone") return ids.has(id);
      if (kind === "nsg") return nsgs.has(id.toLowerCase());
      if (!value || typeof value !== "object") return false;
      if (kind === "nsgRule" && "nsg" in value) return nsgs.has(String(value.nsg).toLowerCase());
      if (kind === "inventory" && "field" in value && "entry" in value) {
        const entry = value.entry;
        if (entry && typeof entry === "object" && "id" in entry) {
          const key = String(entry.id).toLowerCase();
          return (value.field === "subnets" && subnets.has(key)) || (value.field === "vnets" && vnets.has(key));
        }
      }
      return false;
    }
  };
}
