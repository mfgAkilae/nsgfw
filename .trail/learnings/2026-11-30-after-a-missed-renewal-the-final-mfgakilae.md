---
title: After a missed renewal the final Ack must identify a committed publication
author: MfgAkilae
date: 2026-11-30
branch: scratch/128-preview-finish-ack
id: l-cbbcc5b0
scope: repo
status: active
src: agent
touches:
  - apps/server/src/preview-pool.ts
  - apps/server/test/preview-ack.db.test.ts
  - apps/server/test/preview-pool.unit.test.ts
---

## Decided
Once a parent heartbeat has confirmed claim loss, match both the claim identity and the worker's committed publication state before allowing another dispatch on that thread. Recheck the deadline in the message handler because a message can run before an overdue timer.

## Tried and ruled out
Checking the shared state only in the polling callback left a gap. We blocked the original writer on the Change Set row, expired and reclaimed its request, let the parent observe the failed renewal, then published the winner. The original writer returned false and sent its ordinary Ack from finally. Handling that Ack between polls gave the next job to the losing thread.

## Watch out
Exercise the interval after the missed renew has been processed. The second default slot can park the same poll there. Check the original thread's exit and the later dispatch identity as well as the winner's stored result.

In the code: apps/server/src/preview-pool.ts and apps/server/test/preview-ack.db.test.ts.
