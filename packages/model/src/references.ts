import { anyAddress, anyService } from "./schemas.js";
import type { AddressGroup, RuleBase } from "./schemas.js";

type Path = (string | number)[];
type ReferenceKind = "address" | "zone" | "service" | "serviceGroup";
export type RelationCode =
  | "duplicateId"
  | "duplicateZoneName"
  | "duplicateSubnet"
  | "duplicateManagedNsg"
  | "subnetIsZone"
  | "unknownReference"
  | "wrongReferenceKind"
  | "addressGroupCycle";

type Report = (code: RelationCode, path: Path, value: string) => void;

// Explicit stack so even a deeply nested, flatly stored graph can be validated.
function checkCycles(
  groups: Map<string, { group: AddressGroup; index: number }>,
  report: Report,
) {
  const visited = new Set<string>();
  const active = new Set<string>();
  for (const [id, root] of groups) {
    if (visited.has(id)) continue;
    active.add(id);
    const stack = [{ ...root, next: 0 }];
    for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
      const memberIndex = frame.next++;
      const member = frame.group.members[memberIndex];
      if (member === undefined) {
        visited.add(frame.group.id);
        active.delete(frame.group.id);
        stack.pop();
      } else if (active.has(member)) {
        report(
          "addressGroupCycle",
          ["addresses", frame.index, "members", memberIndex],
          member,
        );
      } else {
        const child = groups.get(member);
        if (child && !visited.has(member)) {
          active.add(member);
          stack.push({ ...child, next: 0 });
        }
      }
    }
  }
}

export function checkReferences(base: RuleBase, report: Report) {
  const kinds = new Map<string, ReferenceKind>([
    [anyAddress.id, "address"],
    [anyService.id, "service"],
  ]);
  function register(kind: ReferenceKind, id: string, path: Path) {
    if (kinds.has(id)) report("duplicateId", path, id);
    else kinds.set(id, kind);
  }

  const subnets = new Set<string>();
  const managedNsgs = new Set<string>();
  const zoneNames = new Set<string>();
  function unique(
    seen: Set<string>,
    key: string,
    code: RelationCode,
    path: Path,
  ) {
    if (seen.has(key)) report(code, path, key);
    seen.add(key);
  }
  base.zones.forEach((zone, i) => {
    register("zone", zone.id, ["zones", i, "id"]);
    unique(zoneNames, zone.name, "duplicateZoneName", ["zones", i, "name"]);
    unique(subnets, zone.subnetId.toLowerCase(), "duplicateSubnet", [
      "zones",
      i,
      "subnetId",
    ]);
    unique(
      managedNsgs,
      zone.managedNsgId.toLowerCase(),
      "duplicateManagedNsg",
      ["zones", i, "managedNsgId"],
    );
  });
  const groups = new Map<string, { group: AddressGroup; index: number }>();
  base.addresses.forEach((object, i) => {
    register("address", object.id, ["addresses", i, "id"]);
    if (
      object.kind === "subnet" &&
      subnets.has(object.subnetId.toLowerCase())
    ) {
      report("subnetIsZone", ["addresses", i, "subnetId"], object.subnetId);
    }
    if (object.kind === "addressGroup")
      groups.set(object.id, { group: object, index: i });
  });
  base.services.forEach((s, i) => {
    register("service", s.id, ["services", i, "id"]);
  });
  base.serviceGroups.forEach((g, i) => {
    register("serviceGroup", g.id, ["serviceGroups", i, "id"]);
  });

  function references(
    ids: string[],
    path: Path,
    allowed: readonly ReferenceKind[],
  ) {
    ids.forEach((id, i) => {
      const kind = kinds.get(id);
      if (kind === undefined) report("unknownReference", [...path, i], id);
      else if (!allowed.includes(kind))
        report("wrongReferenceKind", [...path, i], id);
    });
  }
  const addressKinds = ["address", "zone"] as const;
  const ruleIds = new Set<string>();
  base.rules.forEach((rule, i) => {
    unique(ruleIds, rule.id, "duplicateId", ["rules", i, "id"]);
    references(rule.source, ["rules", i, "source"], addressKinds);
    references(rule.destination, ["rules", i, "destination"], addressKinds);
    references(
      rule.service,
      ["rules", i, "service"],
      ["service", "serviceGroup"],
    );
  });
  for (const { group, index } of groups.values()) {
    references(group.members, ["addresses", index, "members"], addressKinds);
  }
  base.serviceGroups.forEach((g, i) => {
    references(g.members, ["serviceGroups", i, "members"], ["service"]);
  });
  checkCycles(groups, report);
}
