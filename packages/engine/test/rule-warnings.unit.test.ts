import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  type RuleBase,
} from "@nsgfw/model";
import { ruleWarnings, translateWithDiagnostics } from "@nsgfw/engine";
import { expect, it } from "vitest";
import { estate, inventory, rule, zone } from "./evaluation-estate.js";

it("collects all five nonblocking warnings using actual Rule costs, nested groups and configured management ports", () => {
  const base = estate([]);
  base.addresses.push(
    {
      kind: "addressGroup",
      id: "public",
      name: "public",
      members: ["internet", anyAddress.id],
    },
    { kind: "addressGroup", id: "nested", name: "nested", members: ["public"] },
    { kind: "addressGroup", id: "empty", name: "empty", members: [] },
    {
      kind: "addressGroup",
      id: "unused-group",
      name: "unused",
      members: ["vnet"],
    },
  );
  base.services.push({
    kind: "service",
    id: "range",
    name: "range",
    protocol: "udp",
    ports: { from: 1024, to: 2048 },
  });
  base.serviceGroups.push(
    {
      kind: "serviceGroup",
      id: "range-group",
      name: "range",
      members: ["range"],
    },
    { kind: "serviceGroup", id: "all", name: "all", members: [anyService.id] },
    {
      kind: "serviceGroup",
      id: "unused-services",
      name: "unused",
      members: [],
    },
  );
  base.rules.push(
    rule("broad", {
      source: ["nested"],
      destination: [anyAddress.id],
      service: ["all"],
    }),
    rule("range-allow", {
      source: ["web", "internet"],
      service: ["range-group"],
    }),
    rule("no-coverage", { source: ["empty"] }),
    rule("disabled-ref", { enabled: false, source: ["web"], service: ["sql"] }),
  );
  const valid = ruleBaseSchema.parse(base);
  const result = translateWithDiagnostics(valid, inventory);
  const options = {
    fanOutThreshold: 1,
    managementPorts: [
      { protocol: "tcp", port: 22 },
      { protocol: "udp", port: 1024 },
      { protocol: "udp", port: 2048 },
      { protocol: "tcp", port: 2048 },
      { protocol: "udp", port: 2049 },
    ],
  } as const;
  const warnings = ruleWarnings(valid, result.ruleCosts, options);
  expect(warnings).toEqual([
    {
      code: "allowsEverything",
      severity: "warning",
      params: { ruleId: "broad" },
    },
    {
      code: "internetManagementPort",
      severity: "warning",
      params: { ruleId: "broad", managementPorts: options.managementPorts },
    },
    {
      code: "manyManagedNsgs",
      severity: "warning",
      params: { ruleId: "broad", managedNsgCount: 2, threshold: 1 },
    },
    {
      code: "internetManagementPort",
      severity: "warning",
      params: {
        ruleId: "range-allow",
        managementPorts: [
          options.managementPorts[1],
          options.managementPorts[2],
        ],
      },
    },
    {
      code: "writesNothing",
      severity: "warning",
      params: { ruleId: "no-coverage" },
    },
    ...["vnet", "unused-group", "unused-services"].map((objectId) => ({
      code: "unusedObject",
      severity: "warning",
      params: { objectId },
    })),
  ]);
  expect(result.findings).toEqual([]);
  expect(result.nsgs).toHaveLength(2);
});

it("counts each Managed NSG once and compares strictly above the default threshold of 100", () => {
  const zones = Array.from({ length: 101 }, (_, i) =>
    zone("zone-" + String(i), `10.1.${String(i)}.0/24`),
  );
  for (const count of [100, 101]) {
    const base = estate(
      [
        rule("broad", {
          source: [anyAddress.id],
          destination: [anyAddress.id],
        }),
      ],
      zones.slice(0, count),
    );
    const { ruleCosts } = translateWithDiagnostics(base, inventory);
    expect(ruleCosts[0]).toEqual({
      ruleId: "broad",
      managedNsgCount: count,
      nsgRuleCount: count * 2,
    });
    const warnings = ruleWarnings(base, ruleCosts);
    expect(warnings.filter((w) => w.code === "manyManagedNsgs")).toHaveLength(
      count === 101 ? 1 : 0,
    );
    expect(
      warnings.find((w) => w.code === "internetManagementPort")?.params
        .managementPorts,
    ).toEqual(
      [22, 3389, 5985, 5986].map((port) => ({ protocol: "tcp", port })),
    );
  }
});

it("matches both catch-all CIDRs and Internet inside groups, and distinguishes private prefixes, protocols, and deny Rules", () => {
  const base = estate([]);
  for (const [id, prefix] of [
    ["v4", "0.0.0.0/0"],
    ["private", "10.0.0.0/8"],
  ] as const)
    base.addresses.push({ id, name: id, kind: "cidr", prefix });
  for (const id of ["v4", "private", "internet", "vnet"]) {
    base.addresses.push({
      id: "group-" + id,
      name: id,
      kind: "addressGroup",
      members: ["web", id],
    });
    base.rules.push(rule(id + "-rule", { source: ["group-" + id] }));
  }
  base.rules.push(rule("deny", { source: [anyAddress.id], action: "deny" }));
  const valid = ruleBaseSchema.parse(base);
  const { ruleCosts } = translateWithDiagnostics(valid, inventory);
  const managementRules = (b: RuleBase) =>
    ruleWarnings(b, ruleCosts).flatMap((w) =>
      w.code === "internetManagementPort" ? [w.params.ruleId] : [],
    );
  expect(managementRules(valid)).toEqual(["v4-rule", "internet-rule"]);
  // The current model validates IPv4 Address objects. Exercise the engine's
  // documented IPv6 selector against the same costs without widening the model.
  base.addresses = base.addresses.map((a) =>
    a.id === "v4" && a.kind === "cidr" ? { ...a, prefix: "::/0" } : a,
  );
  expect(managementRules(base)).toEqual(["v4-rule", "internet-rule"]);
  expect(
    ruleWarnings(valid, ruleCosts, { managementPorts: [] }).some(
      (w) => w.code === "internetManagementPort",
    ),
  ).toBe(false);
});

it("marks an enabled Rule whose only row is elided, and counts a disabled Rule's indirect Object references", () => {
  const base = estate([]);
  base.addresses.push({
    kind: "ip",
    id: "outside",
    name: "on-premises",
    address: "10.0.1.4",
  });
  base.serviceGroups.push({
    kind: "serviceGroup",
    id: "used-only-by-disabled",
    name: "unused for now",
    members: ["sql"],
  });
  base.rules.push(
    rule("elided", { destination: ["outside"] }),
    rule("disabled", { enabled: false, service: ["used-only-by-disabled"] }),
  );
  const costs = translateWithDiagnostics(
    ruleBaseSchema.parse(base),
    inventory,
  ).ruleCosts;
  expect(ruleWarnings(base, costs)).toEqual([
    {
      code: "writesNothing",
      severity: "warning",
      params: { ruleId: "elided" },
    },
    ...["internet", "vnet"].map((objectId) => ({
      code: "unusedObject",
      severity: "warning",
      params: { objectId },
    })),
  ]);
});
