---
title: Member-step boundaries are barrier rows that the worker confirms as of the last write before them
author: MfgAkilae
date: 2026-12-01
branch: feat/221-member-barriers
id: l-2129f3a8
scope: repo
status: active
replaces: l-2aa3376c
src: agent
touches:
  - README.md
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/membership-drift.db.test.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - apps/web/src/Deployments.tsx
  - apps/web/src/deployment-messages.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/deployment-views.ts
  - packages/db/src/drift-overwrite.ts
  - packages/db/src/member-drift.ts
---

## Decided
A member-step boundary between groups of writes is stored as one arm_resource_write row with kind memberBarrier instead of one edge per pair of writes. The barrier waits with 0 s on the writes before it, and on confirmation gets succeeded_at equal to the latest of them. The writes after it depend on it with the Settle time, so waits and settle_from after a worker restart match the edges exactly. The worker and the Terraform stage confirm it without an Azure call. Groups where before times after is at most before plus after stay edges, so small plans keep their old format. The planner groups interfaces by the ASGs of their atoms and the ASGs their subnets' NSGs reference.

The membership Overwrite stores its barriers the same way, as rows overwrite/<id>/barrier-<n>. Before a newer Version supersedes a barrier whose writes before it all succeeded, prepareDeployment confirms it, so the new Version inherits the Settle floor (greatest(at, settle_from) + Settle) as it did with edges.

## Tried and ruled out
- Barrier entries in the dependencies list with SQL aggregation: each write after it evaluates all writes before it, again N1×N2 per sweep.
- Confirming with succeeded_at = now() and 0 s after the barrier: after a worker restart the full Settle time would not start again.
- Following a barrier dependency to its predecessors in the active-wait query instead of confirming before the supersede: writeWaitQuery also serves the worker and the view, and the recursion would cost every sweep.

## Watch out
- Every query that hands write rows to Azure must leave memberBarrier rows out: the Stage 2 pre-check, inventory_skipped, verify, write counts and Terraform pull request groups.
- member_overwrite_lock counts a write without a VNet in every VNet, so it must skip memberBarrier rows. Migration 053 redefines it.
- Migration 053 fences older workers and Preview readers for plans and open Overwrites that hold a barrier.
- An older console shows unknown write kinds through the depUnknownWrite fallback.
- NSG-to-interface held edges stay C×N (#230).

In the code: packages/engine/src/member-steps.ts, packages/engine/src/write-plan.ts (WriteBarrier, order), packages/db/src/deployment-plan.ts (confirmMemberBarriers before the supersede), packages/db/src/member-drift.ts (planMemberOverwrite), packages/db/src/deployment-views.ts (boundary_waits), apps/server/src/arm-deployment.ts, apps/server/src/terraform-stages.ts, packages/db/src/migrations/053-member-barriers.ts, packages/engine/test/reference/write-plan.ts.
