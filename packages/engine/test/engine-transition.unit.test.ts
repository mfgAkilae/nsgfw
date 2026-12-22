import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  computeDraftPreview,
  evaluateFlow,
  translateDraft,
  translateWithDiagnostics,
  versionWriteState,
  type TranslationSnapshot,
} from "../src/index.js";
import { rule } from "./preview-fixture.js";

// Generated using createTranslationSnapshot from 3247dda (1.1.1), with the
// existing inbound Rule pinned at priority 971. Keep the old emitted rows.
const historical = JSON.parse(
  readFileSync(
    new URL("./fixtures/engine-1.1.1.json", import.meta.url),
    "utf8",
  ),
) as TranslationSnapshot & { engineVersion: string };
const baseline = historical.base;
const candidate = {
  ...baseline,
  rules: [...baseline.rules, rule("other-rule", "other", "other")],
};
const edits = [
  {
    revision: 1,
    kind: "rule",
    verb: "create",
    id: "other-rule",
    name: "Other",
  },
] as const;

it.each([true, false])(
  "retranslates the pinned Version and previews its writes on upgrade (placement index %s)",
  (indexed) => {
    const { placements, ...rows } = historical;
    expect(placements).toBeDefined();
    const stored = indexed ? historical : rows;
    const input = {
      baseline,
      candidate,
      stored,
      toolPaths: { reviewKey: "upgrade", paths: [] },
      deployed: versionWriteState(historical),
      observedVnets: [],
      edits: [...edits],
    };
    const full = translateWithDiagnostics(
      candidate,
      stored.inventory,
      stored.nsgs,
    );
    const { snapshot } = translateDraft(input);
    expect(snapshot.nsgs).toEqual(full.nsgs);
    expect(snapshot.usage).toEqual(full.usage);
    const artifact = computeDraftPreview(input);
    expect(artifact).toMatchObject({
      status: "ready",
      preview: { affectedZoneIds: ["edge", "other"] },
      plan: { steps: [["nsg:nsg-a", "nsg:nsg-b"]] },
    });
    if (artifact.status !== "ready") throw new Error("Expected ready Preview");
    expect(
      artifact.preview.nsgs.find((n) => n.managedNsgId === "nsg-a")?.rules,
    ).toMatchObject([
      {
        kind: "changed",
        before: { rule: { source: ["::ffff:c000:208"], priority: 971 } },
        after: { rule: { source: ["::c000:208"], priority: 971 } },
      },
    ]);
    const decisions = (s: TranslationSnapshot) =>
      ["::192.0.2.8", "::ffff:192.0.2.8"].map(
        (address) =>
          evaluateFlow(
            s.nsgs,
            {
              source: { address },
              destination: { address: "fd00:1::1", managedNsgId: "nsg-a" },
              protocol: "tcp",
              port: 443,
            },
            { scopes: s.base.zones },
          ).verdict,
      );
    expect(decisions(historical)).toEqual(["deny", "allow"]);
    expect(decisions(snapshot)).toEqual(["allow", "deny"]);
    // Once published, a same-engine edit to the other Zone can reuse edge.
    const next = translateDraft({
      baseline: candidate,
      candidate: baseline,
      stored: snapshot,
      edits: [],
    });
    expect(next.translatedNsgIds).toEqual(["nsg-b"]);
    expect(next.snapshot.nsgs[0]).toBe(snapshot.nsgs[0]);
  },
);

it.each([null, "1.2.0", "1.3.0"])(
  "attributes only the Zone with changed resources when repairing engine %s",
  (priorEngine) => {
    const artifact = computeDraftPreview({
      baseline,
      candidate: baseline,
      stored: { ...historical, engineVersion: priorEngine },
      toolPaths: { reviewKey: "upgrade", paths: [] },
      deployed: versionWriteState(historical),
      observedVnets: [],
      edits: [],
    });
    expect(artifact).toMatchObject({
      status: "ready",
      preview: { affectedZoneIds: ["edge"] },
      plan: { steps: [["nsg:nsg-a"]] },
    });
  },
);
