---
title: "Check an expensive per-Deployment condition once per candidate, not inside a scan that multiplies it"
author: MfgAkilae
date: 2026-12-01
branch: feat/235-lease-linear
id: l-e8721b6c
scope: repo
status: active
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
Check an expensive per-Deployment condition once per candidate, not as a filter inside a scan whose row estimate multiplies it. dueArmDeployments finds the waiting Deployments of the tenant first, behind offset 0, and checks each once in a materialized CTE, because the planner charges a filter for every row the scan reads: a never-analyzed environment table is estimated at about 200 rows and the Deployment history multiplies further, so the query planned at 521k, JIT compiled with inlining and optimization, and that took more than 3 s on the CI runners.

## Tried and ruled out
- unnest(array(...)) over the Environments: the planner flipped the join and stayed at 88k with 4,000 writes and history.
- set local jit = off: the codebase uses it nowhere, and it would hide the cost instead of removing it.

## Watch out
A new query that uses writeWaitQuery, onlyPeerWork or another per-Deployment check in a filter needs a plan-cost assertion against jit_above_cost in a fixture without statistics; local runs stay fast because JIT on a developer machine finishes within the timeout.

In the code: packages/db/src/arm-deployments.ts (dueArmDeploymentsQuery), apps/server/test/member-barriers.db.test.ts (the plan cost test), packages/db/test/peer-lease.perf.test.ts.
