---
title: Recover optional writer evidence after a legacy permission refresh
author: MfgAkilae
date: 2026-11-30
branch: scratch/121-managed-asg-inventory-editor
id: l-53d26158
scope: repo
status: active
src: agent
touches:
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/src/environment-service.ts
  - packages/db/src/migrations/039c-managed-asg.ts
---

## Decided
Keep a successor-only permission result on its existing Writer row. When a predecessor refresh replaces that row, schedule the next check within a minute. The current worker then verifies the subscription again. This preserves the predecessor's real permission report and prevents stale grants from authorizing publication.

## Tried and ruled out
A short retry timestamp alone proved only that a refresh was due. It did not prove a serving worker could recover the optional evidence with the installer grants and normal scheduling path. Run both generations' permission writers and inspect the stored report after each.

## Watch out
A fake Environment with a subscription reservation but an empty configured subscription list cannot exercise the daily inspection. Seed the actual subscription scope. The test advances the due timestamp and keeps the normal current worker and permission evaluation in the loop.

In the code: apps/server/test/managed-asg-upgrade.db.test.ts exercises refreshDuePermissions in apps/server/src/environment-service.ts after the compiled 039b worker rewrites permission_check. packages/db/src/migrations/039c-managed-asg.ts sets the predecessor retry deadline.
