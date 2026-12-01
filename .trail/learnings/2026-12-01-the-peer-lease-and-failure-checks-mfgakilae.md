---
title: The peer lease and failure checks follow no chain because the local edges of a Version form no cycle
author: MfgAkilae
date: 2026-12-01
branch: feat/235-lease-linear
id: l-7920e15f
scope: repo
status: active
replaces: l-3f10bf7c
src: agent
touches:
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - docs/performance/peer-lease-235/MEASURE.md
  - docs/performance/peer-lease-235/bench.json
  - packages/db/src/arm-deployments.ts
  - packages/db/src/arm-write-waits.ts
  - packages/db/test/peer-lease.perf.test.ts
---

## Decided
The peer lease check (onlyPeerWork) and the worker's failure check (failureEndsWork) follow no chain: every pending write of the Environment must wait for a peer, or for a pending (for the failure check also failed or uncertain) write of its own Version, checked with hash joins. The precondition is that the local edges of a Version form no cycle. The engine checks one plan only, but a replan keeps the old local edges and barriers and adds new barriers; the union stays acyclic because every barrier and every edge between write kinds leads forward through createAsg, nic1, nsg and subnet, nic2 and deleteAsg, and edges within a kind come only from the materialized plan.

## Tried and ruled out
- The recursive walk of held writes against every local write: 3.4 to 6.3 s with 2,000 writes behind one barrier, above the runtime pool's 3 s statement_timeout, so dueArmDeployments failed at that scale.
- The recursive walk in the failure path: it planned at 535k, compiled with JIT (1.7 s per sweep) and missed the 3 s timeout at 2,000 held writes; the Deployment then stayed running.

## Watch out
- If the engine ever orders a barrier against that sequence, a cycle shows as waiting or failed instead of a hanging running.
- A CASE in the prior lookup of writeWaitQuery hid both index keys; look a local predecessor up by its key and a peer predecessor through arm_peer_write_history.
- The Deployment view derives the reason a confirmed barrier holds from member_barrier_peer_state (handover, write, drift, target) without reading resource_drift; heldBarriers names the first holder in the order the barrier lists them.

In the code: packages/db/src/arm-write-waits.ts (onlyPeerWork, failureEndsWork, writeWaitQuery, heldBarriers, barrierHolds), packages/db/src/arm-deployments.ts (endedDeploymentsQuery), docs/performance/peer-lease-235/.
