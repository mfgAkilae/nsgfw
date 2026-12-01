---
title: A replan drops the network interfaces of another Environment from a pending barrier
author: MfgAkilae
date: 2026-12-01
branch: feat/245-peer-target-replan
id: l-834cd5ef
scope: repo
status: active
replaces: l-0612b9bc
src: agent
touches:
  - apps/server/src/terraform-github.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - apps/web/src/Deployments.tsx
  - apps/web/src/deployment-messages.ts
  - apps/web/test/deployment-waits.unit.test.ts
  - packages/db/src/arm-deployments.ts
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/deployment-views.ts
  - packages/db/src/index.ts
---

## Decided
A replan rewrites the dependencies of every pending row of the Deployment, barrier rows included. A pending barrier therefore loses its peers in other Environments that the new plan does not name, as the edges did; network interfaces are not in deployed_state and get no witness. The target transfer for NSG and subnet peers (#230) thus matters only for confirmed barriers, and confirmed barriers do not compare network interface targets again (#221), so a stale network interface target cannot hold a barrier after a replan.

## Watch out
- A replan test with a changed network interface target needs a confirmed join as the trigger. A membership change or a leave changes managed_asg_hold, and then a new Deployment supersedes the old one instead of a replan.
- Peer targets come from the planning time of the Environment that holds the barrier. If the other Environment plans later from another Deployed state and writes another step-one target, the worker plans this Deployment again (peerTargetMoved, #245).

In the code: packages/db/src/deployment-plan.ts (the final update of pending rows), apps/server/test/nsg-nic-barriers.db.test.ts (peerLeavesBarrier).
