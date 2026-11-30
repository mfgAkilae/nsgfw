---
title: Keep retained NIC holds outside generic Version history
author: MfgAkilae
date: 2026-11-30
branch: scratch/121-private-managed-hold
id: l-1f51268f
scope: repo
status: active
src: agent
touches:
  - apps/server/test/deployment-managed-asg.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - docs/design/data-model.md
  - packages/db/src/arm-deployments.ts
  - packages/db/src/deployment-lease.ts
  - packages/db/src/deployment-managed-asg.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/draft-previews.ts
  - packages/db/src/migrations/039c-managed-asg.ts
  - packages/db/src/migrations/managed-asg-execution-fence.ts
---

## Decided
During a rolling upgrade, keep Deployment-only NIC holds in separate versioned storage. Both generations read the same ordinary Instance history. An old reader serializes unknown Version Facts, even after the corresponding Address has been removed. A pending Leave outlives desired state and still needs its original packet boundary.

## Tried and ruled out
An additional Fact kind and redaction in the current API cannot protect an already running historical binary. Hiding all Version Facts with row-level security would also change the visibility of independent settings, translations and history.

## Watch out
Recheck effective access to both source relations when a worker reads holds or claims a lease. A retained Leave must continue to block affected work after pin visibility changes. Verify with a private NIC that appears in no desired Object so that a match in an ordinary Diff, Export or Preview can only have come from operational state.

In the code: `packages/db/src/migrations/managed-asg-holds.ts`, `packages/db/src/deployment-managed-asg.ts` and `apps/server/test/managed-asg-upgrade.db.test.ts`.
