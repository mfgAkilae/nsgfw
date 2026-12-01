---
title: Member-step boundaries are barrier rows that the worker confirms as of the last write before them
author: MfgAkilae
date: 2026-12-01
branch: feat/221-member-barriers
id: l-e504c976
scope: repo
status: active
replaces: l-77c07f30
src: agent
touches:
  - README.md
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/versions.db.test.ts
  - packages/db/src/arm-write-waits.ts
  - packages/engine/src/member-steps.ts
  - packages/engine/src/write-plan.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/member-drift.ts
  - packages/db/src/deployment-views.ts
  - apps/server/src/arm-deployment.ts
---

## Decided
A member-step boundary between groups of writes is stored as one arm_resource_write row with kind memberBarrier instead of one edge per pair of writes. The barrier waits with 0 s on the writes before it, and on confirmation gets succeeded_at equal to the latest of them. The writes after it depend on it with the Settle time, so waits and settle_from after a worker restart match the edges exactly. The worker and the Terraform stage confirm it without an Azure call. Groups where before times after is at most before plus after stay edges, so small plans keep their old format. The planner groups interfaces by the ASGs of their atoms and the ASGs their subnets' NSGs reference.

The membership Overwrite stores its barriers the same way, as rows overwrite/<id>/barrier-<n>. Before a newer Version supersedes a barrier whose writes before it all succeeded, prepareDeployment confirms it, so the new Version inherits the Settle floor as it did with edges. A barrier that only some writes before it passed hands the superseding Version the Settle floor and those writes as predecessors (passedBarrierWaits, linear through per-barrier maxima).

A confirmed barrier still holds the writes after it while a write before it in another Environment loses what its edge checked on every read: Drift on that resource, a write in flight or uncertain there, or an unconfirmed Handover of that Environment (the rule of migration 047). When the Deployed row of such a resource is confirmed again, the writes after it wait a Settle time from the latest confirmed_at of those rows, as the edge does from proof.confirmed_at, but without comparing the target, so the next member step there delays them by one Settle time instead of holding them for good. writeWaitQuery evaluates held and restarted barriers once per query in a CTE, the worker reads them once per sweep with provenAt as text (heldMemberBarriers), and the send permit once per write.

## Tried and ruled out
- Barrier entries in the dependencies list with SQL aggregation: each write after it evaluates all writes before it, again N1×N2 per sweep.
- Confirming with succeeded_at = now() and 0 s after the barrier: after a worker restart the full Settle time would not start again.
- Following a barrier dependency to its predecessors in the active-wait query: writeWaitQuery also serves the worker and the view, and the recursion would cost every sweep.
- Comparing the peer target hash after confirmation: the writes after the barrier would hang for good once the other Environment writes the next member step of the same network interface.
- Releasing at the barrier's old succeeded_at once a hold ends: an edge restarts its Settle time when the Drift poll or an Overwrite confirms the peer row again, so the barrier released while the peer network interface still propagated.

## Watch out
- Every query that hands write rows to Azure must leave memberBarrier rows out: the Stage 2 pre-check, inventory_skipped, verify, write counts and Terraform pull request groups.
- member_overwrite_lock counts a write without a VNet in every VNet, so it must skip memberBarrier rows. Migration 053 redefines it.
- Migration 053 fences older workers and Preview readers for plans and open Overwrites that hold a barrier.
- The hold reads resource_drift directly, not through the owner-rights view peer_write_confirmation, so serving roles need the Drift runtime grants; test fixtures with only the serving grants must grant select on drift_check and resource_drift.
- The hold does not check environment_member again: a subscription that leaves the peer Environment releases the barrier, where an edge held for good.
- A local barrier is not checked again after confirmation, because a local edge only checked status confirmed.
- onlyPeerWork costs held × local writes (#235).

In the code: packages/engine/src/member-steps.ts, packages/engine/src/write-plan.ts, packages/db/src/arm-write-waits.ts (heldBarriers, barrierBefores, passedBarrierWaits, confirmMemberBarriers), packages/db/src/deployment-plan.ts, packages/db/src/member-drift.ts, packages/db/src/deployment-views.ts, apps/server/src/arm-deployment.ts, apps/server/src/terraform-stages.ts, packages/db/src/migrations/053-member-barriers.ts, packages/engine/test/reference/write-plan.ts.
