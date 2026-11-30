---
title: Measure the guarded cold Preview load separately from warm reuse
author: MfgAkilae
date: 2026-11-30
branch: docs/128-preview-guard-evidence
id: l-28820017
scope: repo
status: active
src: agent
---

## Decided

Measure the guarded Preview full load separately from a retained signature and from standalone metadata statements. Use fresh database seeds for the bounded REST comparison. The corrected guard can preserve a transfer benefit while its cold payload still spills to temporary blocks.

## Tried and ruled out

A warm hit alone did not show the cold cost. On the 40,000-row fixture at product commit 3d360a0d the isolated guarded fill wrote 16,286 temp blocks and returned 40,000 rows, while the warm signature wrote zero and returned one. A single 20-Editor wave showed fewer full reads and lower total writes, but it cannot isolate a planner alternative. The published runner removes the seeded database immediately after the client exits, so this run had no post-client window for paired EXPLAIN queries.

## Watch out

Keep pg_stat_statements executor totals separate from request wall time. Result-row counts do not expose scans inside the Origin/Count guard. To compare materialization plans on the same seeded data, prepare a separate diagnostic before the runner starts and capture wave deltas before any diagnostic execution.

In the code: docs/performance/preview-guard-3d360a0d/README.md, docs/performance/preview-guard-3d360a0d/evidence.json.
