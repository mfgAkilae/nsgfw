---
title: Held NSG writes form barriers like member-step boundaries but compare their targets like edges
author: MfgAkilae
date: 2026-12-01
branch: feat/230-nsg-nic-edges
id: l-9868d14e
scope: repo
status: active
replaces: l-736c0a43
src: agent
touches:
  - GLOSSARY.md
  - README.md
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/membership-drift.db.test.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - apps/server/test/versions.db.test.ts
  - docs/adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md
  - docs/performance/nsg-nic-barriers-230/MEASURE.md
  - packages/db/src/arm-deployments.ts
  - packages/db/src/arm-write-waits.ts
---

## Decided
NSG and subnet writes that a member step holds back are grouped like member-step boundaries: writes that wait for the same writes with the same wait (settle or privateEndpointSettle) form one group, and a group whose product exceeds its sum becomes a barrier in the format of migration 053, so no migration is needed. A Deployment stores one barrier row per Environment of the NSG writes after it; such rows are always named by barrier and Environment.

A barrier after NSG or subnet writes behaves like the edges it replaces across Versions. Its ID covers the targets of those writes, so a Version that changes them plans another barrier instead of reusing a confirmed one. Once confirmed, it holds the writes after it while an NSG or subnet write before it in another Environment lacks its target there, read through peer_write_confirmation with target_hash. A replan gives the barrier row the new targets of its NSG and subnet peers, so the hold ends once they are confirmed. Network interface peers keep the rule of #221 and are never compared again.

## Tried and ruled out
- Comparing NSG targets without handing the barrier the new targets on replan: the replan keeps the local barrier dependency of the writes after it, so they waited for good.
- Fixing the ID in barrierRows instead of the engine: the Preview and the Deployment would name the barrier differently.

## Watch out
- A held barrier with NSG or subnet writes before it must not count as a member write in the recent query of prepareDeployment, or a superseding Version moves its Settle floor to the last NSG write. A confirmed one that an active wait names passes its NSG writes on through passedBarrierWaits(confirmed), so a worker restart keeps their Crossing flows.
- Barrier rows must not cost a Terraform Environment its closing-only exemption (terraformPlanClosesOnly filters kind).
- A membership-only change plans again only while the pending membership stays the same. When managed_asg_hold changes, queue_managed_asg_jobs queues a new Deployment for every Environment with open writes, so tests of the replan use pure joins.

In the code: packages/engine/src/write-plan.ts, packages/db/src/deployment-plan.ts (barrierRows, recent, replan target transfer), packages/db/src/arm-write-waits.ts (heldBarriers), apps/server/test/nsg-nic-barriers.db.test.ts.
