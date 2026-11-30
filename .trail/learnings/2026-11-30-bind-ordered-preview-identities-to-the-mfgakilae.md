---
title: Bind ordered Preview identities to the row load and preserve inherited reads
author: MfgAkilae
date: 2026-11-30
branch: fix/128-deployed-state-cache-correctness
id: l-01b4049f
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

Use the ordinary Preview ordering and bind the effective sort collation to the projection. A miss retains only the ordered identities from the statement that returned the rows. A hit checks the rows selected by its own statement.

## Tried and ruled out

A parent catalog flag or an earlier signature is insufficient to establish the fill's inheritance expansion. PostgreSQL can attach a child after the signature while the transaction keeps its original data snapshot. Reading heap system columns in a SELECT over an inherited foreign table also fails even when they appear only inside a CASE. The local file_fdw check returned the row normally and failed as soon as the projection requested ctid and xmin from the inherited relation.

## Watch out

Separate heap-parent identity reads from the inherited branch inside one ordered load. Keep the latter in ordinary query results and bypass retention if any selected row came from a child on either side. Avoid turning this correctness comparison into a Preview latency claim.

In the code: packages/db/src/preview-deployed-state.ts, packages/db/test/preview-deployed-state.db.test.ts, docs/performance/preview-windows-cd41f5e2/warm-follow-up.mjs.
