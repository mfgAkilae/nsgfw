import { expect, it } from "vitest";
import { ruleBaseSchema } from "@nsgfw/model";
import {
  computeDraftPreview,
  createTranslationSnapshot,
  previewSummary,
  versionWriteState,
} from "../src/index.js";
import { inventory, rule, zone } from "./preview-fixture.js";

const sub = "/subscriptions/s";
const web = zone("web", "10.1.1.0/24"),
  db = zone("db", "10.1.3.0/24");
const nic = {
  id: sub + "/networkinterfaces/nic-1",
  kind: "nic" as const,
  environmentId: "example",
  name: "nic-1",
  vnetId: "spoke",
  managedAsgId: sub + "/applicationsecuritygroups/asg-admins",
  addresses: [{ subnetId: web.subnetId, address: "10.1.1.4" }],
};
const baseline = ruleBaseSchema.parse({
  zones: [web, db],
  rules: [rule("rdp", "admins", db.id)],
  services: [],
  serviceGroups: [],
  addresses: [
    { id: "admins", name: "Admins", kind: "managedAsg", workloads: [nic] },
  ],
});
const facts = inventory([web, db]);
const stored = createTranslationSnapshot(baseline, facts);

function preview(
  environments: string[],
  extra: Partial<Parameters<typeof computeDraftPreview>[0]> = {},
) {
  return computeDraftPreview({
    baseline,
    candidate: {
      ...baseline,
      rules: [...baseline.rules, rule("ssh", "admins", db.id)],
    },
    stored,
    writerScopes: ["example|" + sub],
    // Nothing of the Managed ASG is deployed yet.
    memberSteps: { environments, deployed: { asgs: [], members: [] } },
    deployed: versionWriteState({
      ...stored,
      nsgs: createTranslationSnapshot(
        { ...baseline, rules: [], addresses: [] },
        facts,
      ).nsgs,
    }),
    observedVnets: facts.vnets,
    edits: [
      { revision: 1, kind: "rule", verb: "create", id: "ssh", name: "ssh" },
    ],
    toolPaths: { reviewKey: "test", paths: [] },
    ...extra,
  });
}

it("keeps Managed ASG and network interface writes with their edges and member steps in the Preview plan", () => {
  const artifact = preview(["example"]);
  if (artifact.status !== "ready") throw Error(JSON.stringify(artifact));
  const asg = "asg:" + nic.managedAsgId.toLowerCase();
  const join = "nic1:" + nic.id.toLowerCase();
  const nsg = "nsg:" + db.managedNsgId;
  expect(
    artifact.plan.writes.map(({ id, kind, step }) => ({ id, kind, step })),
  ).toEqual([
    { id: asg, kind: "createAsg", step: undefined },
    { id: join, kind: "updateNic", step: 1 },
    { id: nsg, kind: "updateNsg", step: undefined },
  ]);
  expect(artifact.plan.writes[1]?.member).toMatchObject({
    join: [nic.managedAsgId.toLowerCase()],
    leave: [],
    value: { nicId: nic.id.toLowerCase(), ips: ["10.1.1.4"], vnetId: "spoke" },
  });
  // Under the Deployed NSG the join changes no flow, so it is the first member
  // step. The NSG write in its VNet waits a Settle time behind it.
  expect(
    artifact.plan.edges.map(({ before, after, wait }) => [before, after, wait]),
  ).toEqual([
    [asg, join, "succeeded"],
    [join, nsg, "settle"],
  ]);
  expect(artifact.plan.steps).toEqual([[asg], [join], [nsg]]);
  expect(previewSummary(artifact)).toMatchObject({ writes: 3, steps: 3 });
});

it("plans no membership writes for an Environment without member steps", () => {
  const artifact = preview([]);
  if (artifact.status !== "ready") throw Error(JSON.stringify(artifact));
  expect(artifact.plan.writes.map((w) => w.kind)).toEqual(["updateNsg"]);
  expect(previewSummary(artifact)).toMatchObject({ writes: 1, steps: 1 });
});

it("marks the membership writes of a Terraform Environment and names the ASGs its pipeline would copy from IPv6", () => {
  const team = sub + "/applicationsecuritygroups/asg-team";
  const artifact = preview(["example"], {
    terraformEnvironments: ["example"],
    stored: createTranslationSnapshot(baseline, {
      ...facts,
      externalAsgs: [{ id: team, members: [], ipv6OnlyMemberIds: [nic.id] }],
    }),
  });
  if (artifact.status !== "ready") throw Error(JSON.stringify(artifact));
  expect(
    artifact.plan.writes.map(({ kind, pipeline, ipv6Copied }) => ({
      kind,
      pipeline,
      ipv6Copied,
    })),
  ).toEqual([
    { kind: "createAsg", pipeline: true, ipv6Copied: undefined },
    { kind: "updateNic", pipeline: true, ipv6Copied: [team.toLowerCase()] },
    { kind: "updateNsg", pipeline: undefined, ipv6Copied: undefined },
  ]);
  const arm = preview(["example"]);
  if (arm.status !== "ready") throw Error(JSON.stringify(arm));
  expect(arm.plan.writes.some((w) => w.pipeline)).toBe(false);
});

it("blocks a Preview that adopts an ASG in place in a Terraform Environment", () => {
  const adopted = ruleBaseSchema.parse({
    ...baseline,
    addresses: [
      {
        id: "admins",
        name: "Admins",
        kind: "managedAsg",
        workloads: [{ ...nic, adoptedInPlace: true }],
      },
    ],
  });
  const candidate = {
    ...adopted,
    rules: [...adopted.rules, rule("ssh", "admins", db.id)],
  };
  expect(
    preview(["example"], { candidate, terraformEnvironments: ["example"] }),
  ).toMatchObject({ status: "blocked", reason: "asgAdoptTerraform" });
  expect(preview(["example"], { candidate })).toMatchObject({
    status: "ready",
  });
});

it("lets a Preview in a Terraform Environment drop an ASG adopted in place and plans no write on it", () => {
  const adopted = ruleBaseSchema.parse({
    ...baseline,
    addresses: [
      {
        id: "admins",
        name: "Admins",
        kind: "managedAsg",
        workloads: [{ ...nic, adoptedInPlace: true }],
      },
    ],
  });
  const artifact = preview(["example"], {
    baseline: adopted,
    stored: createTranslationSnapshot(adopted, facts),
    candidate: { ...adopted, rules: [], addresses: [] },
    terraformEnvironments: ["example"],
    edits: [
      { revision: 1, kind: "rule", verb: "delete", id: "rdp", name: "rdp" },
    ],
  });
  if (artifact.status !== "ready") throw Error(JSON.stringify(artifact));
  expect(artifact.preview.managedAsgs).toMatchObject([
    { kind: "removed", before: { id: nic.managedAsgId.toLowerCase() } },
  ]);
  expect(artifact.plan.writes.map((w) => w.kind)).not.toEqual(
    expect.arrayContaining(["deleteAsg"]),
  );
});
