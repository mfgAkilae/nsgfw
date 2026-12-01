---
title: Held NSG writes form barriers like member-step boundaries but compare their targets like edges
author: MfgAkilae
date: 2026-12-01
branch: feat/230-nsg-nic-edges
id: l-c30f04f5
scope: repo
status: active
replaces: l-9868d14e
src: agent
touches:
  - README.md
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - docs/adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/deployment-plan.ts
  - packages/engine/src/write-plan.ts
---

## Decided
NSG and subnet writes that a member step holds back are grouped like member-step boundaries: writes that wait for the same writes with the same wait (settle or privateEndpointSettle) form one group, and a group whose product exceeds its sum becomes a barrier in the format of migration 053, so no migration is needed. A Deployment stores one barrier row per Environment of the NSG writes after it; such rows are always named by barrier and Environment.

A barrier after NSG or subnet writes behaves like the edges it replaces across Versions. Its ID covers the targets of those writes, so a Version that changes them plans another barrier instead of reusing a confirmed one. Once confirmed, it holds the writes after it while an NSG or subnet write before it in another Environment lacks its target there, read through peer_write_confirmation with target_hash. On replan, a peer gets its new target only while the new plan still orders that write before a write after the barrier, through an edge or a barrier. A peer whose Deployed and desired state still equal the target the barrier waits for stays, as matchingPeers keeps an edge live. Every other peer is dropped, and a Settle time that a later confirmation of a dropped peer started again stays with the writes after the barrier as a confirmedAt witness, as with edges. Network interface peers keep the rule of #221 and are never compared again.

## Tried and ruled out
- Giving every NSG peer its new target on replan: the joins hung until the other Environment confirmed that target, and for good when that write failed.
- Dropping a peer without a witness: the writes after the barrier lost a Settle time that a Drift poll or an Overwrite had started again.
- Comparing NSG targets without updating them on replan: the replan keeps the local barrier dependency of the writes after it, so they waited for good.
- Fixing the ID in barrierRows instead of the engine: the Preview and the Deployment would name the barrier differently.

## Watch out
- A newer Version usually does not replan the old Deployment. If it changes a remote NSG without touching the flows of any Managed ASG member, managed_asg_hold changes and queue_managed_asg_jobs queues a new Deployment, so the old barrier is superseded. Only a change that touches a member that does not move replans it; tests of the replan use such a member.
- A direct prepareDeployment call in a test acts like a worker takeover while settle_sweep_active is true or with a new workerStartedAt, and starts the Settle time again, which hides a witness. Set settle_sweep_active=false and pass settle_from as startedAt to act as a later sweep.
- A held barrier with NSG or subnet writes before it must not count as a member write in the recent query of prepareDeployment; a confirmed one that an active wait names passes its NSG writes on through passedBarrierWaits(confirmed).
- Barrier rows must not cost a Terraform Environment its closing-only exemption.
- The worker sends the writes of one sweep in sequence by position, but two writes of one step can still swap order when their shared deadline passes between the two wait checks. Compare the PUTs of one step without order.

In the code: packages/engine/src/write-plan.ts, packages/db/src/deployment-plan.ts (barrierRows, recent, replan block with peerBefores, afters and the dropped witness), packages/db/src/arm-write-waits.ts (heldBarriers), apps/server/test/nsg-nic-barriers.db.test.ts.
