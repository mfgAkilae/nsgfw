// Issue 238: bytes of the Preview artifact by part for the #230 wave: the
// #128 lab estate plus the member VNet of
// docs/performance/member-steps-209/repro/member-estate.mjs (issue 230
// version, variant app-asgs), whose NICS interfaces move from blue to green
// while SPOKES Zones list blue's IPs through the IP fallback. Runs
// computeDraftPreview, the function the Preview worker and the uncached
// oracle both call, and prints the bytes of each part as JSON.
// Usage, after `corepack pnpm exec tsc -b`:
//   node docs/performance/preview-size-238/profile.mjs [NICS] [SPOKES] [LAB]
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  computeDraftPreview,
  createTranslationSnapshot,
  targetMembership,
  versionWriteState,
} from "../../../packages/engine/dist/index.js";
import { ruleBaseSchema } from "../../../packages/model/dist/index.js";

const nics = Number(process.argv[2] ?? 2000);
const spokes = Number(process.argv[3] ?? 200);
const lab = Number(process.argv[4] ?? 20000);
// The identifiers of the #128 and #209 harnesses, so IDs weigh the same.
const environmentId = "fc75f57b-7db8-42cb-8a6e-000000000002";
const subscription = "fc75f57b-7db8-42cb-8a6e-0000000000aa";
const network =
  "/subscriptions/" + subscription + "/resourcegroups/bench/providers/microsoft.network/";
const vnetId = network + "virtualnetworks/members";
const region = "westeurope";
const subnetOf = (name) => vnetId + "/subnets/" + name;
const nicId = (i) =>
  network + "networkinterfaces/app-" + String(i).padStart(5, "0");
const asgId = (name) => network + "applicationsecuritygroups/asg-" + name;
const nicIp = (i) => `10.200.${(i + 4) >>> 8}.${(i + 4) & 255}`;
const spokeName = (i) => "spoke-" + i;
const spokePrefix = (i) => `10.201.${i + 1}.0/24`;
const settings = (egressPosture) => ({
  egressPosture,
  extraPrefixes: [],
  inheritedDefaults: {
    inboundFromVirtualNetwork: false,
    outboundToVirtualNetwork: false,
    outboundToInternet: false,
  },
});
const memberZone = (id, prefix, posture) => ({
  id,
  name: "Members " + id,
  environmentId,
  vnetId,
  subnetId: subnetOf(id),
  managedNsgId: network + "networksecuritygroups/nsg-" + id,
  prefixes: [prefix],
  settings: settings(posture),
});
const workload = (i, asg) => ({
  kind: "nic",
  id: nicId(i),
  name: "app-" + String(i).padStart(5, "0"),
  vnetId,
  environmentId,
  managedAsgId: asgId(asg),
  addresses: [{ subnetId: subnetOf("app"), address: nicIp(i) }],
});
/** Interfaces NICS and NICS + 1 stay in green and blue. */
function memberObjects(moved) {
  const tier = Array.from({ length: nics }, (_, i) => i);
  return [
    {
      kind: "managedAsg",
      id: "blue",
      name: "blue",
      workloads: [
        ...(moved ? [] : tier.map((i) => workload(i, "blue"))),
        workload(nics + 1, "blue"),
      ],
    },
    {
      kind: "managedAsg",
      id: "green",
      name: "green",
      workloads: [
        ...(moved ? tier.map((i) => workload(i, "green")) : []),
        workload(nics, "green"),
      ],
    },
  ];
}
const rule = (id, source, destination, service = "builtin:any-service") => ({
  id,
  name: id,
  source,
  destination,
  service: [service],
  enabled: true,
  action: "allow",
  owner: { kind: "group", id: "editors" },
  comment: "",
  ticketReference: "",
});
const service = (id, port) => ({
  kind: "service",
  id,
  name: id,
  protocol: "tcp",
  ports: { from: port, to: port },
});

const labZones = Array.from({ length: lab }, (_, i) => ({
  id: "z" + i,
  name: "Zone " + i,
  environmentId,
  vnetId: "lab",
  subnetId: "s" + i,
  managedNsgId: "n" + i,
  prefixes: [`10.${i >>> 8}.${i & 255}.0/24`],
  settings: settings("strict"),
}));
const labAddresses = Array.from({ length: lab / 2 }, (_, i) => ({
  id: "a" + i,
  name: "Address " + i,
  kind: "ip",
  address: `192.0.${i >>> 8}.${i & 255}`,
}));
const app = memberZone("app", "10.200.0.0/20", "strict");
const data = memberZone("db", "10.201.0.0/24", "destination-enforced");
const spokeZones = Array.from({ length: spokes }, (_, i) =>
  memberZone(spokeName(i), spokePrefix(i), "destination-enforced"),
);
const base = (moved) =>
  ruleBaseSchema.parse({
    zones: [...labZones, app, data, ...spokeZones],
    addresses: [...labAddresses, ...memberObjects(moved)],
    rules: [
      ...labAddresses.map((a, i) =>
        rule("r" + i, [a.id], ["z" + 2 * i, "z" + (2 * i + 1)]),
      ),
      rule("r-blue", ["blue"], ["db"], "pg"),
      rule("r-green", ["green"], ["db"], "sql"),
      rule("r-blue-app", ["blue"], ["app"], "metrics"),
      rule("r-green-app", ["green"], ["app"], "jobs"),
      ...(spokes
        ? [rule("r-spokes", ["blue"], spokeZones.map((z) => z.id), "pg")]
        : []),
    ],
    services: [
      service("pg", 5432),
      service("sql", 1433),
      service("metrics", 9100),
      service("jobs", 9101),
    ],
    serviceGroups: [],
  });
const subnet = (zone, asgUnsupported = false) => ({
  id: zone.subnetId,
  vnetId: zone.vnetId,
  prefixes: zone.prefixes,
  region,
  privateEndpointIps: [],
  privateEndpointNetworkPolicies: "Enabled",
  asgUnsupported,
});
const vnets = [
  { id: "lab", addressSpaces: ["10.0.0.0/9"], peerings: [] },
  { id: vnetId, addressSpaces: ["10.200.0.0/15"], peerings: [] },
];
const inventory = {
  applicationGatewayV2SubnetIds: [],
  outsideZonePrefixes: [],
  privateEndpointSubnetIds: [],
  vnets,
  subnets: [
    ...labZones.map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.prefixes,
      region,
    })),
    subnet(app),
    subnet(data),
    // Spoke NSGs cannot reference the ASGs, so they list blue's IPs.
    ...spokeZones.map((z) => subnet(z, true)),
  ],
};

const baseline = base(false);
const stored = createTranslationSnapshot(baseline, inventory);
const artifact = computeDraftPreview({
  baseline,
  candidate: base(true),
  stored,
  deployed: versionWriteState(stored),
  observedVnets: vnets,
  writerScopes: [environmentId + "|/subscriptions/" + subscription],
  memberSteps: {
    environments: [environmentId],
    deployed: targetMembership(baseline.addresses, inventory),
  },
  edits: ["blue", "green"].map((id) => ({
    revision: 1,
    kind: "addresses",
    verb: "edit",
    id,
    name: id,
  })),
  toolPaths: { reviewKey: "0".repeat(64), paths: [] },
});
assert.equal(artifact.status, "ready", JSON.stringify(artifact).slice(0, 400));

const size = (value) => Buffer.byteLength(JSON.stringify(value) ?? "");
const parts = (o) =>
  Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, size(v)]));
const { preview } = artifact;
const changed = new Set(preview.nsgs.map((n) => n.managedNsgId.toLowerCase()));
const spokeNsg = preview.nsgs.find((n) => n.managedNsgId.endsWith("nsg-spoke-0"));
// Address lists of more than one entry kept in the rule rows of the NSG part.
const lists = preview.nsgs.flatMap((n) =>
  n.rules.flatMap((change) =>
    ["before", "after"].flatMap((side) =>
      change[side]
        ? ["source", "destination"]
            .map((field) => change[side].rule[field])
            .filter((list) => list.length > 1)
            .map((list) => JSON.stringify(list))
        : [],
    ),
  ),
);
const distinct = new Set(lists);
const bytes = (list) => list.reduce((s, l) => s + Buffer.byteLength(l), 0);
console.log(
  JSON.stringify(
    {
      nics,
      spokes,
      lab,
      artifact: size(artifact),
      withoutPlan: size(artifact) - size(artifact.plan),
      parts: parts(artifact),
      plan: parts(artifact.plan),
      preview: parts(preview),
      nsgChanges: preview.nsgs.length,
      spokeNsg: spokeNsg && {
        bytes: size(spokeNsg),
        rules: spokeNsg.rules.map((r) => ({
          kind: r.kind,
          name: (r.after ?? r.before).rule.name,
          bytes: size(r),
          before: r.before && {
            bytes: size(r.before),
            sources: r.before.rule.source.length,
            sourceBytes: size(r.before.rule.source),
          },
          after: r.after && {
            bytes: size(r.after),
            sources: r.after.rule.source.length,
          },
        })),
      },
      managedAsgs: preview.managedAsgs?.map((c) => ({
        kind: c.kind,
        id: (c.after ?? c.before).id.split("/").pop(),
        bytes: size(c),
        before: c.before?.members.length,
        after: c.after?.members.length,
        memberBytes: size((c.after ?? c.before).members[0]),
      })),
      usage: {
        entries: preview.usage.length,
        ofChangedNsgs: preview.usage.filter((u) =>
          changed.has(u.managedNsgId.toLowerCase()),
        ).length,
        bytesOfChangedNsgs: size(
          preview.usage.filter((u) => changed.has(u.managedNsgId.toLowerCase())),
        ),
      },
      inlineLists: {
        lists: lists.length,
        distinct: distinct.size,
        bytes: bytes(lists),
        distinctBytes: bytes([...distinct]),
      },
    },
    null,
    2,
  ),
);
