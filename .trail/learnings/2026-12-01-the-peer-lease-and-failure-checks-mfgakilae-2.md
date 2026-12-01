---
title: "The peer lease and failure checks follow no chain, and stay linear only while the planner keeps hash joins"
author: MfgAkilae
date: 2026-12-01
branch: feat/245-peer-target-replan
id: l-95cfcb4b
scope: repo
status: active
replaces: l-7920e15f
src: agent
touches:
  - docs/performance/peer-lease-235/MEASURE.md
  - packages/db/src/arm-deployments.ts
  - packages/db/src/arm-write-waits.ts
---

## Decided
The peer lease check (onlyPeerWork) and the worker's failure check (failureEndsWork) follow no chain: every pending write of the Environment must wait for a peer, or for a pending (for the failure check also failed or uncertain) write of its own Version. The precondition is that the local edges of a Version form no cycle. The engine checks one plan only, but a replan keeps the old local edges and barriers and adds new barriers; the union stays acyclic because every barrier and every edge between write kinds leads forward through createAsg, nic1, nsg and subnet, nic2 and deleteAsg, and edges within a kind come only from the materialized plan.

## Tried and ruled out
- The recursive walk of held writes against every local write: 3.4 to 6.3 s with 2,000 writes behind one barrier, above the runtime pool's 3 s statement_timeout, so dueArmDeployments failed at that scale.
- The recursive walk in the failure path: it planned at 535k, compiled with JIT (1.7 s per sweep) and missed the 3 s timeout at 2,000 held writes; the Deployment then stayed running.

## Watch out
- The checks are linear only with hash joins, and the SQL does not force them. The planner estimates local_work from the average Deployment of the table. With one Deployment much larger than the others (200 Environments of small Deployments plus one large), it picks nested loops: endedDeploymentsQuery took 0.56 s at 2,000 writes, 1.5 to 3.5 s at 5,000 and 34 to 55 s at 20,000. Benchmarks in which the measured Deployment dominates the table do not show this; seed skew. Issue 250 tracks plan-independent lookups.
- The scheduler's plan cost grows by about 10 per pending write over all waiting Deployments of the tenant; JIT starts at about 10,000 waiting writes.
- If the engine ever orders a barrier against that sequence, a cycle shows as waiting or failed instead of a hanging running.
- A CASE in the prior lookup of writeWaitQuery hid both index keys; look a local predecessor up by its key and a peer predecessor through arm_peer_write_history.
- The Deployment view derives the reason a confirmed barrier holds from member_barrier_peer_state (handover, write, drift, target) without reading resource_drift; heldBarriers names the first holder in the order the barrier lists them.

In the code: packages/db/src/arm-write-waits.ts (onlyPeerWork, failureEndsWork, writeWaitQuery, heldBarriers, barrierHolds), packages/db/src/arm-deployments.ts (endedDeploymentsQuery, dueArmDeploymentsQuery), docs/performance/peer-lease-235/MEASURE.md (Limit).
