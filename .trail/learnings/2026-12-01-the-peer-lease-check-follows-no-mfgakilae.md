---
title: The peer lease check follows no chain because the local writes of a Version form no cycle
author: MfgAkilae
date: 2026-12-01
branch: feat/235-lease-linear
id: l-3f10bf7c
scope: repo
status: active
src: agent
touches:
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - apps/web/src/Deployments.tsx
  - apps/web/src/deployment-messages.ts
  - apps/web/test/deployment-plan.unit.test.ts
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/deployment-views.ts
  - packages/model/src/deployments.ts
---

## Decided
The peer lease check (onlyPeerWork) follows no chain: every pending write of the Environment must wait for a peer, or for a pending write of its own Version, checked with two hash joins. The local writes of one Version form no cycle, because the engine refuses a plan it cannot order ("Not orderable."), so this decides the same as the recursive walk did.

## Tried and ruled out
The recursive walk of held writes against every local write: held × local dependency expansions, 3.4 to 6.3 s with 2,000 writes behind one barrier. That is above the runtime pool's 3 s statement_timeout, so dueArmDeployments failed at that scale instead of only being slow.

## Watch out
- A CASE in the prior lookup of writeWaitQuery hid both index keys and scanned per predecessor; look a local predecessor up by its key and a peer predecessor through arm_peer_write_history, as barrierBefores does.
- The Deployment view derives the reason a confirmed barrier holds from member_barrier_peer_state (order: handover, write, drift, target) without reading resource_drift, which the API role may not read. If that view gets another hold source, barrierHolds must derive it too.

In the code: packages/db/src/arm-write-waits.ts (onlyPeerWork, writeWaitQuery, heldBarriers, barrierHolds), packages/db/src/deployment-views.ts, docs/performance/peer-lease-235/.
