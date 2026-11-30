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

function preview(environments: string[]) {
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
