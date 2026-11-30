---
title: "A Pre-check waiver is keyed by Change set, assignment and resource, and any admin of an Affected Zone may grant it once the Change set is submitted"
author: MfgAkilae
date: 2026-11-30
branch: feat/116-precheck-waivers
id: l-65b58aa0
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/migrations/043-precheck-waivers.ts
  - packages/db/src/precheck-waivers.ts
  - packages/db/src/change-sets.ts
  - apps/server/src/policy-precheck.ts
---

## Decided
Following data-model.md and console.md, a waiver row is keyed by Change set, assignment and resource and stores the waived finding. It applies only while the current finding equals the stored one, so a changed finding blocks again after a Rebase. A new grant for the same assignment and resource replaces the old waiver with its own audit entry. Any admin of an Affected Zone who can see the Change set may grant or withdraw: participants in Open, and approvers or admins through the Review in Submitted and Approved. Grant and withdraw never change state, Approvals or revision.

## Tried and ruled out
Keying by the full finding key: stricter, but it diverged from the data model and let several waivers pile up per resource. Limiting waivers to participants: a new deny finding at the stage-1 check of a scheduled Commit of an Approved Change set could then not be waived by the admin who has to decide.

## Watch out
Several deny findings of one assignment on one resource (an initiative with several deny definitions) share one waiver slot; the others keep blocking. The applies flag reflects the last pre-check of the current revision.

In the code: packages/db/src/migrations/043-precheck-waivers.ts, packages/db/src/precheck-waivers.ts, packages/db/src/change-sets.ts (reviewedChangeSet), apps/server/src/policy-precheck.ts.
