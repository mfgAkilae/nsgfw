---
title: Member-step boundaries are barrier rows that the worker confirms as of the last write before them
author: MfgAkilae
date: 2026-12-01
branch: feat/221-member-barriers
id: l-932ff555
scope: repo
status: active
replaces: l-e504c976
src: agent
touches:
  - README.md
  - apps/server/test/deployment-access.db.test.ts
  - apps/server/test/drift-resolution-roles.ts
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/versions.db.test.ts
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/migrations/053-member-barriers.ts
  - scripts/grant-serving-roles.sql
  - scripts/verify-hosting-grants.sql
  - scripts/verify-split-roles.sql
---

## Decided
A member-step boundary between groups of writes is stored as one arm_resource_write row with kind memberBarrier instead of one edge per pair of writes. The barrier waits with 0 s on the writes before it, and on confirmation gets succeeded_at equal to the latest of them. The writes after it depend on it with the Settle time, so waits and settle_from after a worker restart match the edges exactly. The worker and the Terraform stage confirm it without an Azure call. Groups where before times after is at most before plus after stay edges, so small plans keep their old format. The planner groups interfaces by the ASGs of their atoms and the ASGs their subnets' NSGs reference.

The membership Overwrite stores its barriers the same way, as rows overwrite/<id>/barrier-<n>. Before a newer Version supersedes a barrier whose writes before it all succeeded, prepareDeployment confirms it, so the new Version inherits the Settle floor as it did with edges. A barrier that only some writes before it passed hands the superseding Version the Settle floor and those writes as predecessors (passedBarrierWaits, linear through per-barrier maxima).

A confirmed barrier still holds the writes after it while a write before it in another Environment loses what its edge checked on every read: Drift on that resource, a write in flight or uncertain there, or an unconfirmed Handover of that Environment (the rule of migration 047). When the Deployed row of such a resource is confirmed again, the writes after it wait a Settle time from the latest confirmed_at of those rows, as the edge does from proof.confirmed_at, but without comparing the target, so the next member step there delays them by one Settle time instead of holding them for good. The hold reads the other Environment only through the owner-rights view member_barrier_peer_state (migration 053), as edges read peer_write_confirmation, so serving roles need no Drift grants.

## Tried and ruled out
- Barrier entries in the dependencies list with SQL aggregation: each write after it evaluates all writes before it, again N1×N2 per sweep.
- Confirming with succeeded_at = now() and 0 s after the barrier: after a worker restart the full Settle time would not start again.
- Following a barrier dependency to its predecessors in the active-wait query: writeWaitQuery also serves the worker and the view, and the recursion would cost every sweep.
- Comparing the peer target hash of a network interface after confirmation: the writes after the barrier would hang for good once the other Environment writes the next member step of the same interface.
- Releasing at the barrier's old succeeded_at once a hold ends: an edge restarts its Settle time when the Drift poll or an Overwrite confirms the peer row again.
- Reading resource_drift, recovery_handover and the Deployed tables directly in the hold: the Deployment view runs it as the API role, which reads peer proof only through views, and a partial Deployment returned HTTP 500.

## Watch out
- Every query that hands write rows to Azure must leave memberBarrier rows out: the Stage 2 pre-check, inventory_skipped, verify, write counts and Terraform pull request groups.
- member_overwrite_lock counts a write without a VNet in every VNet, so it must skip memberBarrier rows. Migration 053 redefines it.
- Migration 053 fences older workers and Preview readers for plans and open Overwrites that hold a barrier, and grants member_barrier_peer_state to every role that reads peer_write_confirmation. A test fixture that builds serving roles grants select on both views, because PostgreSQL checks every relation of a query when it plans it.
- Read member_barrier_peer_state in a lateral subquery per Environment with offset 0, because as a plain join the filter on environment_id does not reach its tables. Drive that lateral with unnest(array(...)), not select distinct over a CTE: there the planner assumes 100 Environments, the estimate crosses the JIT threshold, and dueArmDeployments spent 2 s in JIT per call in the tests.
- The hold does not check environment_member again: a subscription that leaves the peer Environment releases the barrier, where an edge held for good.
- A local barrier is not checked again after confirmation, because a local edge only checked status confirmed.
- Barrier tests that expect a write to still wait need a Settle time of a minute or more; 1 s windows failed on slow CI runners.
- onlyPeerWork costs held × local writes (#235).

In the code: packages/engine/src/member-steps.ts, packages/engine/src/write-plan.ts, packages/db/src/arm-write-waits.ts (heldBarriers, barrierBefores, passedBarrierWaits, confirmMemberBarriers), packages/db/src/migrations/053-member-barriers.ts (member_barrier_peer_state), packages/db/src/deployment-plan.ts, packages/db/src/member-drift.ts, packages/db/src/deployment-views.ts, apps/server/src/arm-deployment.ts, apps/server/src/terraform-stages.ts.
