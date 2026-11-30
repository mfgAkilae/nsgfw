---
title: Check that current Preview relation names still bind to the captured tables
author: MfgAkilae
date: 2026-11-30
branch: fix/128-deployed-state-cache-correctness
id: l-a9d0372c
scope: repo
status: active
src: agent
touches:
  - docs/performance/preview-windows-cd41f5e2/README.md
  - docs/performance/preview-windows-cd41f5e2/prepare.py
  - docs/performance/preview-windows-cd41f5e2/warm-follow-up.mjs
  - packages/db/src/preview-deployed-state.ts
  - packages/db/test/preview-deployed-state.db.test.ts
---

## Decided

For a cached Preview projection, qualify the captured heap parents and verify that the current unqualified names still resolve to those OIDs. Prove that the inheritance-expanded join selects only those parents and has the same row count. Read the ordinary projection when the binding cannot be proved.

## Tried and ruled out

An AccessShare lock on a base table does not stop a table in an earlier search_path schema from taking its name. Combining an ONLY branch with a child branch filtered against an earlier table OID could return the new table's row from both branches.

## Watch out

Use the captured names for both optimized join shapes and validate actual selected table origins. Test a two-session rename after projection binding on cold and warm reads, for both tables. Historical 40,000-row probe results belong to their earlier product trees.

In the code: packages/db/src/preview-deployed-state.ts, packages/db/test/preview-deployed-state.db.test.ts.
