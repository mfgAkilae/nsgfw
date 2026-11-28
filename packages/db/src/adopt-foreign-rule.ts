import { randomUUID } from "node:crypto";
import {
  importNsgs,
  snapshotRules,
  type PlacementInventory,
} from "@nsgfw/engine";
import type { RuleBase, Zone } from "@nsgfw/model";
import type { DriftDifference } from "@nsgfw/model/deployments";
import { ruleOperation } from "./rule-operations.js";

export function mapForeignRule(
  base: RuleBase,
  inventory: PlacementInventory,
  zone: Zone,
  change: DriftDifference,
  actor: string,
) {
  if (
    !change.field.startsWith("securityRules/") ||
    change.deployed !== "null" ||
    change.azure === "null"
  )
    return;
  const name = change.field.slice("securityRules/".length);
  const properties = JSON.parse(change.azure) as Record<string, unknown>;
  const id = zone.managedNsgId + "/securityRules/" + name;
  let rules;
  try {
    rules = snapshotRules({
      id: zone.managedNsgId,
      name,
      subnetIds: [zone.subnetId],
      nicIds: [],
      rules: [{ id, name, properties }],
    });
  } catch {
    return;
  }
  const proposal = importNsgs(
    base,
    inventory,
    [{ zoneId: zone.id, nsg: { id: zone.managedNsgId, rules } }],
    {
      owner: { kind: "user", id: actor },
      ruleIds: randomUUID,
      objectIds: randomUUID,
    },
  );
  const mapped = proposal.ruleBase,
    newId = proposal.provenance[0]?.ruleId;
  if (!mapped || !newId || proposal.provenance.length !== 1) return;
  const index = mapped.rules.findIndex((r) => r.id === newId),
    value = mapped.rules[index];
  if (!value) return;
  return {
    operation: ruleOperation(
      "create",
      value,
      mapped.rules[index - 1],
      mapped.rules[index + 1],
    ),
    addresses: mapped.addresses.slice(base.addresses.length),
    services: mapped.services.slice(base.services.length),
  };
}
