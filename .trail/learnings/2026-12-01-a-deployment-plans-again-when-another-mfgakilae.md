---
title: A Deployment plans again when another Environment confirms a network interface it waits for with another target
author: MfgAkilae
date: 2026-12-01
branch: feat/245-peer-target-replan
id: l-2a5744d9
scope: repo
status: active
src: agent
touches:
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/arm-deployments.ts
  - packages/db/src/deployment-plan.ts
  - apps/server/src/terraform-github.ts
  - packages/db/src/deployment-views.ts
---

## Decided
A Deployment plans again when another Environment confirms a network interface it waits for with another target (peerTargetMoved), because otherwise it waited until a newer Commit. All must hold: a pending row of the Deployment depends on a nic1 or nic2 write in another Environment; peer_write_confirmation lists that interface with another hash; and the other Environment wrote the interface in a Deployment planned from this Version or later, with nothing open or failed for it. dueArmDeployments then makes the waiting Deployment due, and the replan takes the new target from the Deployed state, so the Deployment no longer writes that resource and plans again only once. The replan inherits the Settle time of the other Environment's recent member writes, so the joins start no earlier than with edges. Terraform Environments plan a running or waiting Deployment again for the same reason, only while no stage is open. The Deployment view marks such a wait with reason "target".

## Tried and ruled out
- The same trigger for NSG and subnet peers: their targets come from the Version, not from the Deployed state, so Drift together with matchingPeers could replan in a loop.
- A trigger that ignores open or failed writes of the interface: it replans in a loop while the other Environment's step two is open or has failed.

## Watch out
Drift, a write in flight or an open Handover leave peer_write_confirmation without a row, so the Deployment keeps waiting as with edges; a failed write of the other Environment keeps it waiting too.

In the code: packages/db/src/arm-write-waits.ts (peerNicWritten, peerTargetMoved), packages/db/src/arm-deployments.ts (dueArmDeployments), packages/db/src/deployment-plan.ts (replan condition), apps/server/src/terraform-github.ts (needed), packages/db/src/deployment-views.ts.
