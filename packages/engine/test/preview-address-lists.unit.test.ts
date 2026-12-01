import { expect, it } from "vitest";
import { ruleBaseSchema, type Rule, type Zone } from "@nsgfw/model";
import {
  addressList,
  computeDraftPreview,
  createTranslationSnapshot,
  expandPreviewNsgs,
  storedPreview,
  targetMembership,
  translateDraft,
  versionWriteState,
  visibleAddressLists,
} from "../src/index.js";

// Issue 238: the #230 wave in small. NICS interfaces move from blue to green;
// the Zones of SPOKES subnets support no ASGs, so their NSGs list blue's IPs.
const environmentId = "lab";
const network =
  "/subscriptions/s/resourcegroups/bench/providers/microsoft.network/";
const vnetId = network + "virtualnetworks/members";
const subnetOf = (name: string) => vnetId + "/subnets/" + name;
const nicId = (i: number) => network + "networkinterfaces/app-" + String(i);
const asgId = (name: string) => network + "applicationsecuritygroups/" + name;
const octets = (...parts: number[]) => parts.map(String).join(".");
const nicIp = (i: number) => octets(10, 200, (i + 4) >>> 8, (i + 4) & 255);

function memberZone(id: string, prefix: string, vnet = vnetId): Zone {
  return {
    id,
    name: id,
    environmentId,
    vnetId: vnet,
    subnetId: vnet === vnetId ? subnetOf(id) : "subnet-" + id,
    managedNsgId:
      vnet === vnetId ? network + "networksecuritygroups/" + id : "nsg-" + id,
    prefixes: [prefix],
    settings: {
      egressPosture: "destination-enforced",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  };
}
function rule(id: string, source: string, destination: string[]): Rule {
  return {
    id,
    name: id,
    source: [source],
    destination,
    service: ["pg"],
    action: "allow",
    enabled: true,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "editors" },
  };
}
const workload = (i: number, asg: string) => ({
  kind: "nic" as const,
  id: nicId(i),
  name: "app-" + String(i),
  vnetId,
  environmentId,
  managedAsgId: asgId(asg),
  addresses: [{ subnetId: subnetOf("app"), address: nicIp(i) }],
});

function moveScenario(nics: number, spokes: number, lab = 0) {
  const app = memberZone("app", "10.200.0.0/20");
  const spokeZones = Array.from({ length: spokes }, (_, i) =>
    memberZone("spoke-" + String(i), octets(10, 201, i + 1, 0) + "/24"),
  );
  const labZones = Array.from({ length: lab }, (_, i) =>
    memberZone("z" + String(i), octets(10, i >>> 8, i & 255, 0) + "/24", "lab"),
  );
  const tier = Array.from({ length: nics }, (_, i) => i);
  const base = (moved: boolean) =>
    ruleBaseSchema.parse({
      zones: [...labZones, app, ...spokeZones],
      addresses: [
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
      ],
      rules: [
        ...(spokes
          ? [
              rule(
                "r-spokes",
                "blue",
                spokeZones.map((z) => z.id),
              ),
            ]
          : []),
      ],
      services: [
        {
          kind: "service",
          id: "pg",
          name: "pg",
          protocol: "tcp",
          ports: { from: 5432, to: 5432 },
        },
      ],
      serviceGroups: [],
    });
  const subnet = (z: Zone, asgUnsupported: boolean) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    region: "westeurope",
    privateEndpointIps: [],
    privateEndpointNetworkPolicies: "Enabled" as const,
    asgUnsupported,
  });
  const inventory = {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
    privateEndpointSubnetIds: [],
    vnets: [
      { id: vnetId, addressSpaces: ["10.200.0.0/15"], peerings: [] },
      { id: "lab", addressSpaces: ["10.0.0.0/9"], peerings: [] },
    ],
    subnets: [
      subnet(app, false),
      ...spokeZones.map((z) => subnet(z, true)),
      ...labZones.map((z) => subnet(z, false)),
    ],
  };
  const baseline = base(false);
  const stored = createTranslationSnapshot(baseline, inventory);
  const input = {
    baseline,
    candidate: base(true),
    stored,
    deployed: versionWriteState(stored),
    observedVnets: inventory.vnets,
    writerScopes: [environmentId + "|/subscriptions/s"],
    memberSteps: {
      environments: [environmentId],
      deployed: targetMembership(baseline.addresses, inventory),
    },
    edits: [
      {
        revision: 1,
        kind: "addresses" as const,
        verb: "edit" as const,
        id: "blue",
        name: "blue",
      },
    ],
    toolPaths: { reviewKey: "test", paths: [] },
  };
  return { input, preview: computeDraftPreview(input) };
}
function ready(artifact: ReturnType<typeof computeDraftPreview>) {
  if (artifact.status !== "ready") throw Error(JSON.stringify(artifact));
  return artifact;
}
const blueBefore = (nics: number) =>
  [...Array.from({ length: nics }, (_, i) => i), nics + 1].map(nicIp);

it("stores an address list that rows of several NSGs repeat once in the Preview and resolves it to the translated rows", () => {
  const { input, preview } = moveScenario(40, 3);
  const artifact = ready(preview);
  expect(artifact.preview.addressLists).toEqual([blueBefore(40)]);
  expect(artifact.preview.nsgs).toHaveLength(3);
  for (const nsg of artifact.preview.nsgs) {
    const [change] = nsg.rules;
    if (change?.kind !== "changed") throw Error(JSON.stringify(nsg));
    expect(change.before.rule.source).toEqual({ list: 0 });
    // A list of one entry stays in its row.
    expect(change.after.rule.source).toEqual([nicIp(41)]);
    expect(
      addressList(change.before.rule.source, artifact.preview.addressLists),
    ).toEqual(blueBefore(40));
  }
  expect(expandPreviewNsgs(artifact.preview)).toEqual(
    translateDraft(input).preview.nsgs,
  );
});

it("keeps an address list in its row when no other row repeats it or it holds fewer than 32 entries", () => {
  for (const [nics, spokes] of [
    [40, 1],
    [20, 3],
  ] as const) {
    const { input, preview } = moveScenario(nics, spokes);
    const artifact = ready(preview);
    expect(artifact.preview).not.toHaveProperty("addressLists");
    expect(artifact.preview.nsgs).toEqual(translateDraft(input).preview.nsgs);
  }
});

it("keeps the usage counts of the NSGs the Preview changes only", () => {
  const { input, preview } = moveScenario(40, 3, 10);
  const artifact = ready(preview);
  const all = translateDraft(input).preview.usage;
  expect(all).toHaveLength(14);
  const changed = artifact.preview.nsgs.map((n) => n.managedNsgId).sort();
  expect(changed).toHaveLength(3);
  expect(artifact.preview.usage.map((u) => u.managedNsgId).sort()).toEqual(
    changed,
  );
  expect(artifact.preview.usage).toEqual(
    all.filter((u) => changed.includes(u.managedNsgId)),
  );
});

it("keeps only the address lists that visible NSG rows reference and numbers them anew", () => {
  const { preview } = moveScenario(40, 3);
  const artifact = ready(preview);
  const lists = [["a"], ...(artifact.preview.addressLists ?? [])];
  const withSource = (source: { list: number }) =>
    artifact.preview.nsgs.map((n) => ({
      ...n,
      rules: n.rules.map((c) =>
        c.kind === "changed"
          ? {
              ...c,
              before: { ...c.before, rule: { ...c.before.rule, source } },
            }
          : c,
      ),
    }));
  const nsgs = withSource({ list: 1 });
  // A gap would tell the reader how many lists hidden NSGs hold.
  expect(visibleAddressLists(lists, nsgs)).toEqual({
    nsgs: withSource({ list: 0 }),
    addressLists: [blueBefore(40)],
  });
  expect(visibleAddressLists(lists, [])).toEqual({ nsgs: [] });
  expect(() => visibleAddressLists(undefined, nsgs)).toThrow(
    "Missing Preview address list 1",
  );
  expect(() => visibleAddressLists([["a"]], nsgs)).toThrow(
    "Missing Preview address list 1",
  );
});

it("puts a list that the visible rows name once back into its row, whatever hidden NSGs hold", () => {
  const { preview } = moveScenario(40, 3);
  const artifact = ready(preview);
  const other = Array.from({ length: 40 }, (_, i) => "10.9.0." + String(i));
  const lists = [blueBefore(40), other];
  const [x, y, z] = artifact.preview.nsgs.map((n, i) => ({
    ...n,
    rules: n.rules.map((c) =>
      c.kind === "changed"
        ? {
            ...c,
            before: {
              ...c.before,
              rule: { ...c.before.rule, source: { list: i === 2 ? 1 : 0 } },
            },
            after:
              i === 1
                ? c.after
                : {
                    ...c.after,
                    rule: { ...c.after.rule, source: { list: 1 } },
                  },
          }
        : c,
    ),
  }));
  if (!x || !y || !z) throw Error("Missing NSG");
  // List 0 is in x and y, list 1 in x and z; x alone names each once.
  const inline = x.rules.map((c) =>
    c.kind === "changed"
      ? {
          ...c,
          before: {
            ...c.before,
            rule: { ...c.before.rule, source: blueBefore(40) },
          },
          after: { ...c.after, rule: { ...c.after.rule, source: other } },
        }
      : c,
  );
  expect(visibleAddressLists(lists, [x])).toEqual({
    nsgs: [{ ...x, rules: inline }],
  });
  expect(visibleAddressLists(lists, [x, y, z])).toEqual({
    nsgs: [x, y, z],
    addressLists: lists,
  });
});

it("refuses a stored Preview whose rows name a list it does not hold", () => {
  const { preview } = moveScenario(40, 3);
  const artifact = ready(preview);
  const { addressLists, ...rest } = artifact.preview;
  expect(addressLists).toHaveLength(1);
  expect(() => storedPreview(rest)).toThrow("Missing Preview address list 0");
  const [first, ...others] = artifact.preview.nsgs;
  if (!first) throw Error("Missing NSG");
  const orphan = {
    ...artifact.preview,
    nsgs: [
      {
        ...first,
        rules: first.rules.map((c) =>
          c.kind === "changed"
            ? {
                ...c,
                before: {
                  ...c.before,
                  rule: { ...c.before.rule, source: { list: 1 } },
                },
              }
            : c,
        ),
      },
      ...others,
    ],
  };
  expect(() => storedPreview(orphan)).toThrow("Missing Preview address list 1");
});

it("turns a stored Preview from before issue 238 into the stored form and keeps the stored form", () => {
  const { input, preview } = moveScenario(40, 3, 10);
  const artifact = ready(preview);
  const json = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
  const { addressLists, ...rest } = artifact.preview;
  expect(addressLists).toHaveLength(1);
  const legacy = {
    ...rest,
    nsgs: expandPreviewNsgs(artifact.preview),
    usage: translateDraft(input).preview.usage,
  };
  expect(legacy.usage.length).toBeGreaterThan(rest.usage.length);
  expect(storedPreview(json(legacy))).toEqual(json(artifact.preview));
  expect(storedPreview(json(artifact.preview))).toEqual(json(artifact.preview));
});

// Issue 238: with the write plan of issue 230 (5.6 MB at the #230 harness)
// the whole Preview stays under 10 MB. Without member steps the plan holds
// only the NSG writes, since the plan before issue 230 needs 800,000 edges.
it("keeps the Preview of 2,000 moving network interfaces and 200 changed NSGs in one VNet under 4.4 MB besides its write plan", () => {
  const { input } = moveScenario(2000, 200, 2000);
  const artifact = ready(
    computeDraftPreview({
      ...input,
      memberSteps: { ...input.memberSteps, environments: [] },
    }),
  );
  expect(artifact.preview.nsgs).toHaveLength(200);
  const { plan, ...rest } = artifact;
  expect(plan.writes).toHaveLength(200);
  expect(JSON.stringify(rest).length).toBeLessThan(4.4e6);
}, 60_000);
