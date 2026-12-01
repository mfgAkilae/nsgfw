---
title: "Peer lease, failure and scheduler checks stay linear under skew using jsonb maps, PK lateral lookups and per-Deployment checks"
author: MfgAkilae
date: 2026-12-01
branch: feat/250-peer-skew
id: l-359fd3ff
scope: repo
status: active
replaces: l-95cfcb4b
src: agent
touches:
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/arm-deployments.ts
  - packages/db/test/peer-lease.perf.test.ts
  - docs/performance/peer-lease-235/MEASURE.md
  - docs/performance/peer-lease-235/bench.json
---

## Decided
- onlyPeerWork and failureEndsWork still follow no chain (valid while local edges of a Version remain acyclic), and no longer rely on PostgreSQL picking hash joins over materialized CTEs. Both aggregate pending (or pending/failed/uncertain) write ids into a jsonb_object_agg map (pending / blocking) and test local edges with ?, passing only root pending writes to writeWaitQuery (with an all-pending cycle fallback in onlyPeerWork).
- writeWaitQuery reads requested writes through askedWrites: select distinct id from unnest(writeIds) id joined laterally to arm_resource_write by primary key (version, id) behind offset 0, with w.environment_id checked outside the offset 0 barrier. Keeping environment_id outside offset 0 prevents PostgreSQL without statistics from picking the narrower arm_environment_writes index and scanning all writes per asked id (40-43 s at 20,000 held root writes without statistics). askedWrites selects only the 11 public columns so split-role serving reads pass.
- dueArmDeployments splits onlyPeerWork out of dueArmDeploymentsQuery into peerLeaseChecksQuery and per-Deployment localWorkQuery (scoped to tenant ARM Environments), keeping 100 waiting Deployments of 2,000 writes each within the runtime timeout (1.3-1.6 s total, 4-5 ms and 0 ms JIT per check).

## Tried and ruled out
- CTE hash joins (issue 235): under skew or without statistics, PostgreSQL picked nested loops (25M-50M rows at 5,000 writes, 48-95 s at 20,000 writes).
- w.id = any(writeIds) or environment_id inside offset 0 in askedWrites: turned quadratic without statistics when root had thousands of writes (held confirmed barriers).
- select x.* inside askedWrites: failed split-role serving reads (42501 permission denied on target/operation).

## Watch out
- Always test both held: false (1 root write) and held: true (all writes in root) with and without analyze; peer-lease-skew.db.test.ts enforces both plus localWorkQuery plan cost below jit_above_cost.
- dueArmDeploymentsQuery's pending overwrite/% check still has no partial index (cost 87-91k at 58k writes, 542k / ~492 ms JIT at 200k writes analyzed, within the 3 s timeout).
