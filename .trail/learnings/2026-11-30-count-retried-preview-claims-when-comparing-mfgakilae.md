---
title: Count retried Preview claims when comparing worker memory peaks
author: MfgAkilae
date: 2026-11-30
branch: scratch/128-windows-geometry-sizing
id: l-89b9f38d
scope: repo
status: active
src: agent
touches:
  - apps/server/src/preview-pool.ts
---

## Decided

Count successful claims, rows actually released, PostgreSQL statement timeouts and completed full reads before interpreting a lower API memory peak as a geometry benefit. Collect each original response deadline and the persisted result independently.

## Tried and ruled out

The exact #197 plus geometry tree completed all 20 edits and used less peak memory than the base in one Windows wave. The same run needed 38 successful claims and released 18 requests after SQL timeouts. Peak memory samples cover different worker lifetimes and amounts of completed work. They cannot isolate the memory cost of geometry. The number of successful SQL statements also omits canceled attempts.

## Watch out

A final worker trace after persistence can be missing even when the artifact exists. Report the trace denominator and leave missing hits unknown. The latest due-to-claim time excludes earlier attempts after a reschedule. Record physical host sharing when comparing wall times.

In the code: apps/server/src/preview-pool.ts, apps/server/src/preview-worker.ts, packages/db/src/draft-previews.ts, docs/performance/preview-geometry-windows-afccb3c7/evidence.json.
