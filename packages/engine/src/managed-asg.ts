import { TranslationValidationError, type Finding } from "./limits.js";
import data from "./limits.v1.json" with { type: "json" };
import type { RuleBase, Workload } from "@nsgfw/model";

type ManagedObject = Extract<
  RuleBase["addresses"][number],
  { kind: "managedAsg" }
>;

export function workloadGroups(object: ManagedObject) {
  const groups = new Map<string, Workload[]>();
  for (const workload of object.workloads) {
    const id =
      workload.kind === "nic" ? workload.managedAsgId?.toLowerCase() : "";
    if (id === undefined) throw new RangeError("Missing Managed ASG pin");
    const members = groups.get(id) ?? [];
    members.push(workload);
    groups.set(id, members);
  }
  return groups;
}

export function managedAsgs(addresses: RuleBase["addresses"]) {
  const groups = new Map<
    string,
    {
      id: string;
      objectId: string;
      vnetId: string;
      environmentId: string;
      members: Workload[];
    }
  >();
  for (const object of addresses) {
    if (object.kind !== "managedAsg") continue;
    for (const [id, members] of workloadGroups(object)) {
      const first = members[0];
      if (!id || !first) continue;
      if (groups.has(id)) throw new RangeError("Duplicate Managed ASG name");
      groups.set(id, {
        id,
        objectId: object.id,
        vnetId: first.vnetId,
        environmentId: first.environmentId,
        members: members.toSorted((a, b) => a.id.localeCompare(b.id)),
      });
    }
  }
  return groups;
}

export function objectWorkloads(addresses: RuleBase["addresses"]) {
  const members = new Map<string, { objectId: string; member: Workload }>();
  for (const o of addresses)
    if (o.kind === "managedAsg")
      for (const member of o.workloads)
        members.set(JSON.stringify([o.id, member.id]), {
          objectId: o.id,
          member,
        });
  return members;
}

export function membershipLimitFindings(base: RuleBase) {
  const findings: Finding[] = [];
  const perNic = new Map<string, { member: Workload; count: number }>();
  const groups = managedAsgs(base.addresses);
  const zoneNsg = (w: Workload) =>
    base.zones.find((z) =>
      w.addresses.some((c) => c.subnetId === z.subnetId.toLowerCase()),
    )?.managedNsgId ??
    w.managedAsgId ??
    w.id;
  function check(
    limit: "asgsPerIpConfiguration" | "ipConfigurationsPerAsg",
    resourceId: string,
    member: Workload,
    count: number,
  ) {
    const maximum = data.limits[limit].value;
    if (count > maximum)
      findings.push({
        code: "limit",
        severity: "error",
        limit,
        count,
        maximum,
        managedNsgId: zoneNsg(member),
        resourceId,
        topRules: [],
      });
  }
  for (const group of groups.values()) {
    let ipv4 = 0;
    for (const member of group.members) {
      const configs = member.addresses.filter(
        (c) => !c.address.includes(":"),
      ).length;
      if (!configs) continue;
      ipv4 += configs;
      const count = (perNic.get(member.id)?.count ?? 0) + 1;
      perNic.set(member.id, { member, count });
    }
    if (group.members[0])
      check("ipConfigurationsPerAsg", group.id, group.members[0], ipv4);
  }
  for (const { member, count } of perNic.values())
    check(
      "asgsPerIpConfiguration",
      member.id,
      member,
      count + (member.existingIpv4Asgs ?? 0),
    );
  if (findings.length) throw new TranslationValidationError(findings);
}
