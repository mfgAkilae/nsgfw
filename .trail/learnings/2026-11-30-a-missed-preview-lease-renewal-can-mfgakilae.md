---
title: A missed Preview lease renewal can race a successful publication and discard a warm worker
author: MfgAkilae
date: 2026-11-30
branch: scratch/128-preview-worker-slots
id: l-c1e33203
scope: repo
status: active
src: agent
touches:
  - apps/server/src/preview-pool.ts
  - apps/server/src/preview-worker.ts
  - packages/db/src/draft-previews.ts
---

## Decided
Track successful persistence, lease renewal and the parent acknowledgement together when diagnosing repeated cold Preview loads. A missed lease renewal can coincide with a successful insert and cause a healthy Worker to be terminated before the pool processes its acknowledgement. Renew returning zero rows is insufficient by itself to attribute a retry or lease expiry.

## Tried and ruled out
The fresh five-slot Full Estate screen on six API and four PostgreSQL vCPU ran 20 distinct revisions. All 20 produced one claim and one persisted Artifact. Five cancel paths released zero rows. Three cancellations occurred at the successful finish/ack boundary and two after persistence began. Four replacement threads ran new full reads. Query timeouts, duplicate claims and a full PostgreSQL connection limit did not explain these extra cold reads.

## Watch out
The same missing-lease result can also mean genuine supersession, expiry or shutdown. Any change to Worker reuse must still fence stale work. A bounded timing screen cannot establish safety for those other paths.

In the code: apps/server/src/preview-pool.ts (renewPreview, cancel and the message handler), apps/server/src/preview-worker.ts (finishPreview and postMessage), packages/db/src/draft-previews.ts (owned request deletion with insert). Measurements: docs/performance/preview-slots-a8c80045/evidence.json.
