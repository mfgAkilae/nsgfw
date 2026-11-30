import { expect, it } from "vitest";
import {
  computeDraftPreview,
  createTranslationSnapshot,
  engineVersion,
  versionWriteState,
  type DraftInput,
  type PlanPolicy,
} from "@nsgfw/engine";
import {
  estate,
  inventory,
  rule,
  zone,
} from "../../../packages/engine/test/evaluation-estate.js";
import { previewPolicyComparison } from "../src/preview-policy-comparison.js";

function freezeJson<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function retained(base: DraftInput["baseline"]) {
  const stored = freezeJson({
    ...createTranslationSnapshot(base, inventory),
    engineVersion,
  });
  const resources = freezeJson(
    stored.nsgs.map((nsg) => ({
      environment_id: "estate",
      resource_id: nsg.managedNsgId,
      arm_state: null,
      kind: "nsg" as const,
      value: structuredClone(nsg),
    })),
  );
  return { resources, stored };
}

it("reuses a comparison only within one pair of retained reader snapshots", () => {
  const source = retained(estate([]));
  const comparisonFor = previewPolicyComparison();
  const compare = comparisonFor(source);
  const live = source.resources[0]?.value;
  const desired = source.stored.nsgs[0];
  if (!compare || !live || !desired) throw Error("Missing retained policy");
  expect(compare(live, desired)).toBe(true);
  expect(comparisonFor(source)).toBe(compare);
  expect(compare(live, desired)).toBe(true);
  for (const roots of [
    { ...source, resources: [...source.resources] },
    { ...source, stored: { ...source.stored } },
    { ...source, stored: null },
  ])
    expect(comparisonFor(roots)).toBeUndefined();
  for (const roots of [
    { ...source, resources: freezeJson(structuredClone(source.resources)) },
    { ...source, stored: freezeJson(structuredClone(source.stored)) },
  ])
    expect(comparisonFor(roots)).not.toBe(compare);

  // Imported observations and newly compiled targets can be equal now and
  // differ on the next comparison with exactly the same object identity.
  const imported = structuredClone(live);
  expect(compare(imported, desired)).toBe(true);
  imported.inbound.pop();
  expect(compare(imported, desired)).toBe(false);
  const compiled = structuredClone(desired);
  expect(compare(live, compiled)).toBe(true);
  compiled.outbound.pop();
  expect(compare(live, compiled)).toBe(false);
  compiled.outbound = structuredClone(desired.outbound);
  expect(compare(live, compiled)).toBe(true);
});

it("retains Crossing evidence, unrelated drift and current review selectors on warm comparisons", () => {
  const web = zone("web", "10.1.1.0/24");
  const api = zone("api", "10.2.1.0/24", "spoke2");
  web.settings.egressPosture = api.settings.egressPosture = "strict";
  const third = zone("unchanged", "10.1.3.0/24");
  const base = estate(
    [rule("old", { destination: ["vnet"], service: ["sql"] })],
    [web, api, third],
  );
  const source = retained(base);
  const compare = previewPolicyComparison()(source);
  if (!compare) throw Error("Missing comparison");
  const extra: PlanPolicy = {
    managedNsgId: "unrelated",
    inbound: [],
    outbound: [],
  };
  const draft: DraftInput = {
    baseline: base,
    candidate: {
      ...base,
      rules: [
        rule("new", {
          source: ["vnet"],
          destination: ["api"],
          service: ["sql"],
        }),
      ],
    },
    stored: source.stored,
    deployed: {
      nsgs: [...source.resources.map((r) => r.value), extra],
      subnets: versionWriteState(source.stored).subnets,
    },
    observedVnets: inventory.vnets ?? [],
    edits: [],
    toolPaths: { reviewKey: "first", paths: [] },
  };
  for (const input of [
    draft,
    {
      ...draft,
      observedVnets: [],
      toolPaths: {
        reviewKey: "second",
        paths: [
          {
            source: { address: "192.0.2.1", asgIds: ["external"] },
            destination: {
              address: "10.2.1.2",
              managedNsgId: api.managedNsgId,
            },
            protocol: "tcp" as const,
            port: 1433,
          },
        ],
      },
    },
  ]) {
    const actual = computeDraftPreview(input, undefined, compare);
    expect(actual).toStrictEqual(computeDraftPreview(input));
    if (actual.status !== "ready") throw Error("Expected a ready Preview");
    expect(actual.plan.edges[0]?.crossings[0]?.witness.destinationPort).toBe(
      1433,
    );
    expect(actual.plan.writes).toContainEqual({
      id: "nsg:unrelated",
      kind: "deleteNsg",
      resourceId: "unrelated",
    });
    expect(actual.toolPaths.reviewKey).toBe(input.toolPaths.reviewKey);
    expect(actual.toolPaths.results.map((r) => r.path)).toEqual(
      input.toolPaths.paths,
    );
  }
});
