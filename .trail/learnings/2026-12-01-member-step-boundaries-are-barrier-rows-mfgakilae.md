---
title: Member-step boundaries are barrier rows that the worker confirms as of the last write before them
author: MfgAkilae
date: 2026-12-01
branch: feat/221-member-barriers
id: l-2aa3376c
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - README.md
  - apps/server/src/terraform-stages.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - apps/web/src/Deployments.tsx
  - apps/web/src/deployment-messages.ts
---

## Decided
A member-step boundary between groups of writes is stored as one arm_resource_write row with kind memberBarrier instead of one edge per pair of writes. The barrier waits with 0 s on the writes before it, and on confirmation gets succeeded_at equal to the latest of them; the writes after it depend on it with the Settle time, so waits and settle_from after a worker restart match the edges exactly. The worker and the Terraform stage confirm it without an Azure call. Groups where before times after is at most before plus after stay edges, so small plans keep their old format. The planner groups interfaces by the ASGs of their atoms and the ASGs their subnets' NSGs reference.

## Tried and ruled out
Barrier entries in the dependencies list with SQL aggregation: each write after it evaluates all writes before it, again N1×N2 per sweep. Confirming with succeeded_at = now() and 0 s after the barrier: after a worker restart the full Settle time would not start again.

## Watch out
Every query that hands write rows to Azure must leave memberBarrier rows out: Stage 2 pre-check, inventory_skipped, verify, write counts and Terraform pull request groups. NSG-to-interface held edges stay C×N. The membership Overwrite expands barriers per write in production. Migration 053 fences older workers and Preview readers only for plans that hold a barrier.

In the code: packages/engine/src/member-steps.ts, packages/engine/src/write-plan.ts (WriteBarrier, order), packages/db/src/deployment-plan.ts, apps/server/src/arm-deployment.ts, apps/server/src/terraform-stages.ts, packages/db/src/migrations/053-member-barriers.ts, packages/engine/test/reference/write-plan.ts.
