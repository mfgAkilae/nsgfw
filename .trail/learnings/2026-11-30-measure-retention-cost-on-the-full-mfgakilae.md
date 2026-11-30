---
title: Measure retention cost on the full Preview fixture before claiming cache hits
author: MfgAkilae
date: 2026-11-30
branch: perf/128-windows-api-sizing
id: l-c3fbe0a0
scope: repo
status: active
src: agent
touches:
  - packages/db/src/draft-previews.ts
  - packages/db/src/preview-deployed-state.ts
  - packages/db/src/published-rule-base.ts
  - packages/db/src/retained-json.ts
  - packages/db/test/preview-deployed-state.db.test.ts
---

## Decided

Size the retained Preview worker data against the full registered fixture and check PostgreSQL call counts alongside latency. A successful artifact check can exercise the fallback in every sample. Treat the cap as an estimate, then verify observed cgroup peaks and enforce the container limit.

## Tried and ruled out

A 64 MiB estimated retention budget preserved all 60 Preview artifacts but still ran 20 full Deployed State reads in each 20-editor wave. The fixture's 40,000 rows carried 37,732,507 bytes of JSON and cost 94,825,044 weighted units before the tuple key. The small differential test accepted the cache because its fixture fit.

## Watch out

Collect both the full Deployed State SELECT and its replacement snapshot projection from pg_stat_statements even when they fall outside the top statements. SQL execution times overlap, and successful correctness and latency checks do not establish cache hit counts. A TID plus raw xmin needs a snapshot watermark and epoch protection because PostgreSQL can retain the original raw xmin on a frozen row.

In the code: packages/db/src/preview-deployed-state.ts, docs/performance/preview-windows-cd41f5e2/prepare.py.
