---
title: Deployment view reads write columns once into scalar-subquery jsonb maps and joins waits by key
author: MfgAkilae
date: 2026-12-01
branch: feat/247-view-jit
id: l-d5fceacd
scope: repo
status: active
src: agent
touches:
  - packages/db/src/deployment-views.ts
  - README.md
---

## Decided
- deploymentDetailQuery reads each write column once into jsonb_object_agg maps keyed by write id, read through scalar InitPlan subqueries instead of joined one-row CTEs (joining the maps carried the whole jsonb object through sort nodes and spilled ~34 GiB of temp files per query at 2,000 writes).
- Join active_waits to arm_resource_write by primary key (version, id) instead of visible_writes, because active_waits holds only ids from key_writes; on fresh tables without statistics PostgreSQL estimated one row per side and rescanned all waits per visible write. Keep the inventory_zone_flag skipped guard in the target-reason branch.
- consumer_waits matches both dependencies naming peerEnvironment (canonicalized via ::uuid::text) and dependencies naming version (::integer) so inherited settle waits and replan settle witnesses without peerEnvironment stay visible in waitingWrites.

## Tried and ruled out
- Per-write correlated subqueries: crossed PostgreSQL JIT thresholds with statistics (~10 s per read from 500 writes).
- Joining one-row jsonb_object_agg map CTEs into the outer query: external merge disk spills (~34 GiB at 2,000 writes).
- Joining active_waits to visible_writes: 16M rows removed by join filter on fresh tables without analyze.

## Watch out
- Always measure and test both before and after analyze with temp_file_limit set.
- Server DB tests require the web bundle (corepack pnpm --filter @nsgfw/web run bundle) or setup fails with missing index.html.
