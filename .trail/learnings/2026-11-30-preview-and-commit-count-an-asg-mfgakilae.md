---
title: "Preview and Commit count an ASG adopted in place in memory, the same way the Deployment seeds it"
author: MfgAkilae
date: 2026-11-30
branch: feat/205-preview-member-writes
id: l-e6099da2
scope: repo
status: active
src: agent
touches:
  - apps/server/test/asg-auto-adopt.db.test.ts
  - apps/server/test/preview-member-writes.db.test.ts
  - packages/db/src/deployment-members.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/draft-previews.ts
  - packages/db/src/policy-preview.ts
  - packages/db/src/versions.ts
  - packages/db/test/member-precheck.unit.test.ts
  - packages/engine/src/member-state.ts
  - packages/engine/test/member-steps.unit.test.ts
---

## Decided
The Preview and the Commit apply the same seeds as the deployment worker, but only in memory: the adopted ASG and its observed IPv4 members count as Deployed before planning. Commit roles may not write a Deployed ARM state, so nothing is written to deployed_member there. The rule that an adopted ASG still used by the Version is created against its adopted state (only the marker is written) lives in the engine's member step states, so the Preview and the Deployment share it. The member pre-checks of the Preview and the Commit get the same Managed ASGs of the VNet and the same adopted baselines as the Deployment.

## Tried and ruled out
Seeding at Commit time in the database: Commit roles may not write arm_state. Keeping the adopted-ASG filter only in the Deployment's planning inputs: the Preview then planned a create against no baseline plus joins for members the ASG already held, and Stage 1 of the Commit failed with Drift on the ASG.

## Watch out
A Deployed ASG row whose tags lack a string marker (for example tags {}) counts as adopted in place. Test fixtures for Deployed Managed ASGs need the Instance marker, otherwise the Preview plans a marker write for them.
The Region of a member subnet outside the Zones comes only with the neutral inventory at publication. The Preview and the Commit plan a Managed ASG with location null, the Deployment with the Region; Stage 1 skips the location compare on null. Pre-existing, not caused by adoption.
Two vitest processes against the same test database fail in beforeEach with "Concurrent Rule Base publication requires retrying the transaction". Run db test files in one process or one after the other.
The Preview loads the workload catalog only while a pin marks an ASG adopted in place that no row holds yet.

In the code: packages/db/src/deployment-members.ts (adoptedAsgSeeds, adoptsInPlace, withAdoptedSeeds, seedAdoptedAsgs, plannedMembership, memberPrecheckWrites), packages/engine/src/member-state.ts (memberStepStates, MemberState.adopted), packages/db/src/draft-previews.ts (loadPreviewSource, materializePreview), packages/db/src/policy-preview.ts, packages/db/src/versions.ts, apps/server/test/asg-auto-adopt.db.test.ts.
