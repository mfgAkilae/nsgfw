import type { Rule, RuleHit } from "@nsgfw/model";
import type { Folder, RuleWorkspace } from "./rule-api.js";

export const filters = ["deny", "disabled", "expiring", "changed"] as const;
export type RuleFilter = (typeof filters)[number];
export interface TableRow {
  rule: Rule;
  number: number;
  hits: RuleHit | null;
  changed: boolean;
  throughChangeSet: boolean;
  source: string;
  destination: string;
  service: string;
  search: string;
  signature: string;
}

export type FolderRow = {
  folder: Folder;
  closed: boolean;
  members: TableRow[];
};
export type GridRow =
  | (TableRow & { folder?: undefined })
  | (FolderRow & { [K in keyof TableRow]?: undefined });

export function tableRows(
  data: RuleWorkspace,
  previous: Map<string, TableRow>,
) {
  const addresses = new Map(data.addresses.map((o) => [o.id, o.name]));
  const services = new Map(data.services.map((o) => [o.id, o.name]));
  const changed = new Set(data.changeSet?.changedRuleIds);
  const widened = new Set(data.throughChangeSet);
  const counts = { deny: 0, disabled: 0, expiring: 0, changed: 0 };
  const rows = data.rules.map((rule) => {
    const number = data.ruleNumbers[rule.id];
    if (number === undefined)
      throw new Error("Missing global Rule number for " + rule.id);
    const throughChangeSet = widened.has(rule.id);
    const names = (ids: string[], catalog: Map<string, string>) =>
      ids.map((id) => catalog.get(id) ?? id).join(", ");
    const source = names(rule.source, addresses),
      destination = names(rule.destination, addresses),
      service = names(rule.service, services);
    const edited = changed.has(rule.id);
    if (edited) counts.changed++;
    if (!rule.enabled) counts.disabled++;
    if (rule.expiryDate) counts.expiring++;
    if (rule.action === "deny") counts.deny++;
    // REST also serves the side editor. Reuse unchanged row objects from a
    // fresh workspace response so AG Grid updates only affected row nodes.
    const hits = data.ruleHits?.[rule.id] ?? null;
    const signature = JSON.stringify([rule, hits]);
    const old = previous.get(rule.id);
    if (
      old &&
      old.signature === signature &&
      old.number === number &&
      old.changed === edited &&
      old.throughChangeSet === throughChangeSet &&
      old.source === source &&
      old.destination === destination &&
      old.service === service
    )
      return old;
    const search = [
      number,
      rule.name,
      rule.id,
      rule.ticketReference,
      rule.owner.id,
      rule.comment,
      source,
      destination,
      service,
      ...rule.source,
      ...rule.destination,
      ...rule.service,
    ]
      .join(" ")
      .toLocaleLowerCase();
    return {
      rule,
      number,
      hits,
      source,
      destination,
      service,
      search,
      signature,
      changed: edited,
      throughChangeSet,
    };
  });
  return { rows, counts };
}

export function matches(
  row: TableRow,
  query: string,
  active: ReadonlySet<RuleFilter>,
  objectId?: string,
) {
  return (
    row.search.includes(query) &&
    (!objectId ||
      row.rule.source.includes(objectId) ||
      row.rule.destination.includes(objectId) ||
      row.rule.service.includes(objectId)) &&
    (!active.has("deny") || row.rule.action === "deny") &&
    (!active.has("disabled") || !row.rule.enabled) &&
    (!active.has("changed") || row.changed) &&
    (!active.has("expiring") || Boolean(row.rule.expiryDate))
  );
}
