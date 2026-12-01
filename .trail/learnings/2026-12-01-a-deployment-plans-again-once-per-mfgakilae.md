---
title: A Deployment plans again once per confirmation of another target and starts its Settle time again
author: MfgAkilae
date: 2026-12-01
branch: feat/245-peer-target-replan
id: l-a8f3e2a3
scope: repo
status: active
replaces: l-2a5744d9
src: agent
touches:
  - apps/server/src/terraform-github.ts
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - packages/db/src/arm-deployments.ts
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/deployment-views.ts
---

## Decided

- A Deployment whose pending write waits for a network interface that another Environment confirmed with another target plans again (issue 245). The new plan drops that wait, so the replan starts the Settle time of every write again (`settle_from` to now). No write starts earlier than its edge would have, even when the confirmation came from an Overwrite or a Drift poll and no recent write carries it.
- The trigger fires once per confirmation: it counts only confirmations with `confirmed_at` after `settle_from`, and the replan moves `settle_from` past them. Without that, a Deployed row that moved without a write replanned on every tick, in ARM and in Terraform.
- The scheduler checks the trigger in a query of its own (`peerTargetMovedQuery`) and merges the result with `dueArmDeployments`.

## Tried and ruled out

- Inheriting the Settle time only from recent writes: it starts at `succeeded_at`, sees neither an Overwrite nor a Drift poll, and starts earlier than the edge even in the normal case. A running Deployment released the joins at once.
- The trigger inside the correlated OR of `dueArmDeployments`: without statistics the plan cost was 784k, JIT took 2.2 s and CI hit the query read timeout.

## Watch out

- A proof row that comes back without a new `confirmed_at` (a confirmed Handover, a re-added environment member, a failed Overwrite without a confirmation) triggers no replan; the Deployment waits for the next Commit, as before issue 245.
- `settle_from` moves only in `prepareDeployment` under the publication lock, after the check; every writer of `deployed_member.confirmed_at` holds that lock. Keep it that way, or a bump can hide a confirmation the check has not seen.

In the code: `peerTargetMoved` in packages/db/src/arm-write-waits.ts, the replan in packages/db/src/deployment-plan.ts (prepareDeployment), `peerTargetMovedQuery` in packages/db/src/arm-deployments.ts, `terraformPlanNeeded` in apps/server/src/terraform-github.ts.
