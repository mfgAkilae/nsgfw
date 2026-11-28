import { anyService, type Rule, type ServiceObject } from "@nsgfw/model";
import { expect, it } from "vitest";
import { packRule, type ResolvedSide } from "../src/packing.js";
import { measureNsg } from "../src/limits.js";
import { rankRules } from "../src/priorities.js";

const rule: Rule = {
  id: "1042",
  name: "web to db",
  enabled: true,
  source: ["web"],
  destination: ["db"],
  service: ["https"],
  action: "allow",
  owner: { kind: "group", id: "network" },
  comment: "",
  ticketReference: "",
};
const side = (
  prefixes: string[],
  extra: Partial<ResolvedSide> = {},
): ResolvedSide => ({ any: false, serviceTags: [], prefixes, ...extra });
const tcp = (from: number, to = from): ServiceObject => ({
  kind: "service",
  id: String(from),
  name: String(from),
  protocol: "tcp",
  ports: { from, to },
});
const dns: ServiceObject = {
  kind: "service",
  id: "dns",
  name: "dns",
  protocol: "udp",
  ports: { from: 53, to: 53 },
};
const db = side(["10.1.3.0/24"]);

it("packs example 2 as six augmented rules and centres the entire block", () => {
  const from = side(["192.168.10.0/24", "172.16.9.9"], {
    serviceTags: ["AzureFrontDoor.Backend"],
    asgIds: ["asg-web-servers-spoke1"],
  });
  const packed = packRule(rule, "inbound", from, db, [
    dns,
    tcp(8443),
    tcp(443),
  ]);
  expect(packed.map((r) => [r.protocol, r.sourcePartition])).toEqual(
    ["Tcp", "Udp"].flatMap((p) => [
      [p, ["prefix", 4]],
      [p, ["tag", "azurefrontdoor.backend"]],
      [p, ["asg", 0]],
    ]),
  );
  expect(packed[0]).toMatchObject({
    name: "nsgfw-r1042-in-5a053af7",
    source: ["172.16.9.9", "192.168.10.0/24"],
    destinationPorts: [
      { from: 443, to: 443 },
      { from: 8443, to: 8443 },
    ],
    description: "Rule 1042: web to db",
  });
  expect(rankRules(packed, []).map((r) => r.priority)).toEqual([
    2097, 2098, 2099, 2100, 2101, 2102,
  ]);
});

it("normalizes hosts, duplicates and contained prefixes per family, preserves adjacent prefixes, and merges adjacent or overlapping ports (example 3)", () => {
  const addresses = side([
    "10.1.2.5",
    "10.1.2.0/24",
    "10.1.2.0/24",
    "10.1.3.0/24",
  ]);
  expect(
    packRule(rule, "inbound", addresses, db, [
      tcp(90, 91),
      tcp(80, 88),
      tcp(89),
      tcp(80),
    ]),
  ).toMatchObject([
    {
      source: ["10.1.2.0/24", "10.1.3.0/24"],
      destinationPorts: { from: 80, to: 91 },
    },
  ]);
  expect(
    packRule(rule, "inbound", addresses, db, [tcp(1, 65535), tcp(0)])[0]
      ?.destinationPorts,
  ).toBe("*");
  expect(
    packRule(rule, "inbound", addresses, db, [dns, anyService, tcp(443)]),
  ).toMatchObject([{ protocol: "*", destinationPorts: "*" }]);
  expect(packRule(rule, "inbound", side([]), db, [tcp(443)])).toEqual([]);
});

it("writes only compatible address families in example 16, with stable ASG fallback identities and wildcard precedence", () => {
  const member = side([], {
    asgIds: ["/ASG/Dual"],
    fallbacks: [{ objectId: "dual", prefixes: ["fd00::4"] }],
  });
  const dual = side(["fd00:3::/64", "10.3.2.0/24"]);
  const far = packRule(rule, "inbound", member, dual, [tcp(22)]);
  expect(far.map((r) => [r.sourcePartition, r.destinationPartition])).toEqual([
    [
      ["fallback", "dual", 6],
      ["prefix", 6],
    ],
    [
      ["asg", 0],
      ["prefix", 4],
    ],
  ]);
  const own = packRule(
    rule,
    "inbound",
    side(["10.1.2.0/24"], { any: true }),
    member,
    [tcp(443)],
  );
  expect(own.map((r) => [r.source, r.destination])).toEqual([
    [["*"], ["fd00::4"]],
    [["*"], ["/asg/dual"]],
  ]);
  const scoped = packRule(
    rule,
    "inbound",
    side(["fd00::/64"], {
      fallbacks: [
        { objectId: "B", prefixes: ["fd00::1"] },
        { objectId: "A", prefixes: ["fd00::/65"] },
        { objectId: "A", prefixes: ["fd00::4"] },
      ],
    }),
    dual,
    [dns],
  );
  expect(scoped.map((r) => [r.sourcePartition, r.source])).toEqual([
    [["prefix", 6], ["fd00::/64"]],
    [["fallback", "A", 6], ["fd00::/65"]],
    [["fallback", "B", 6], ["fd00::1"]],
  ]);
  expect(new Set(scoped.map((r) => r.name)).size).toBe(3);
});

it("deduplicates and orders ASGs by ARM identity, chunks by index and gives each tag a partition", () => {
  const ids = Array.from(
    { length: 21 },
    (_, i) => `/Asg/${String(i).padStart(2, "0")}`,
  );
  const split = (ids: string[]) =>
    packRule(
      rule,
      "outbound",
      db,
      side([], { asgIds: ids, serviceTags: ["B", "A", "a"] }),
      [dns],
    );
  const rows = split([...ids, "/ASG/09"]);
  expect(rows.map((r) => r.destinationPartition)).toEqual([
    ["tag", "a"],
    ["tag", "b"],
    ["asg", 0],
    ["asg", 1],
    ["asg", 2],
  ]);
  expect(rows.map((r) => r.destination.length)).toEqual([1, 1, 10, 10, 1]);
  expect(split(ids.toReversed())).toEqual(rows);
  expect(split([...ids, "/ASG/00a"]).map((r) => r.name)).toEqual(
    rows.map((r) => r.name),
  );
});

it("preserves the example 7 name through prefix, port, rename and action edits, then adds three adjacent siblings", () => {
  const from = side(["10.1.1.0/24"]);
  const first = rankRules(packRule(rule, "inbound", from, db, [tcp(443)]), []);
  const renamed = { ...rule, action: "deny" as const, name: "🔒".repeat(170) };
  const extra = side([...from.prefixes, "192.168.10.0/24"], {
    serviceTags: ["AzureFrontDoor.Backend"],
  });
  const next = rankRules(
    packRule(renamed, "inbound", extra, db, [tcp(443), tcp(8443), dns]),
    first,
  );
  expect(next[0]?.name).toBe(first[0]?.name);
  expect(next[0]?.description.length).toBeLessThanOrEqual(140);
  expect(next[0]?.description).toBe("Rule 1042: " + "🔒".repeat(64));
  expect(next.map((r) => r.priority)).toEqual([2100, 2101, 2102, 2103]);
  expect(new Set(next.map((r) => r.name)).size).toBe(4);
});

it("rejects a real SHA-256 prefix collision and identifies the owning Rule and NSG", () => {
  const packed = packRule(
    rule,
    "inbound",
    side([], { serviceTags: ["TestTag9310", "TestTag33898"] }),
    db,
    [tcp(443)],
  );
  expect(packed.map((r) => r.name)).toEqual(
    Array(2).fill("nsgfw-r1042-in-736f2663"),
  );
  expect(measureNsg("nsg-db", packed, false).findings).toEqual([
    {
      code: "nameCollision",
      severity: "error",
      managedNsgId: "nsg-db",
      ruleId: "1042",
      name: "nsgfw-r1042-in-736f2663",
    },
  ]);
});
