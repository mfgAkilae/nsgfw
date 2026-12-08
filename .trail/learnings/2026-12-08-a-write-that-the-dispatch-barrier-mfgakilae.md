---
title: "A write that the dispatch barrier holds after its intent committed goes back to pending, because nothing reached Azure"
author: MfgAkilae
date: 2026-12-08
branch: t3/deployment-worker-retry-readback
cost: { minutes: 34, tokens: 355343 }
id: l-d2ee0465
scope: repo
status: active
src: agent
touches:
  - apps/server/test/held-dispatch.db.test.ts
  - packages/db/src/arm-deployments.ts
  - packages/azure/src/read.ts
  - packages/azure/src/arm-deployment.ts
  - apps/server/src/arm-deployment.ts
  - packages/db/src/arm-write-waits.ts
---

## Decided
The worker commits a write's intent (status inflight, regional reservation, "sending" audit) and checks the send barrier a second time after Audit delivery. When that second check holds a write that was pending before the intent, the outcome transaction restores status pending and the previous retry_started_at. A failure from that check ends as "failed", never "uncertain": the request was never dispatched.

## Tried and ruled out
Leaving the intent in place and letting the next sweep reconcile it like a write in flight: that sweep treats it as possibly sent. It either fails it as uncertain at once (the Environment access check: "Resource outside verified Environment.") or retries it until the 30-minute window turns it uncertain. An uncertain row fences its resource for every Environment (the start permit's active query has no environment filter) and counts toward the ten writes in flight per subscription and region.

## Watch out
A subscription that leaves the Environment shows up first as an inventory_zone_flag (a view since migration 037), so the barrier answers "busy" before it reaches "outsideEnvironment". Both paths must revert. Only a write that was pending before this intent may be reverted; a write that was already inflight can still have an earlier attempt open in Azure.

In the code: packages/db/src/arm-deployments.ts (runWrites: start and the outcome transaction, flag `withdrawn`), apps/server/test/held-dispatch.db.test.ts (Audit delivery blocked through a FOR UPDATE lock on audit_stdout while the test changes the Environment).
