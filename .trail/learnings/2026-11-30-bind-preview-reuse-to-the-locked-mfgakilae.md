---
title: Bind Preview reuse to the locked projection and effective row policies
author: MfgAkilae
date: 2026-11-30
branch: fix/128-deployed-state-cache-correctness
id: l-aaf43c08
scope: repo
status: active
src: agent
touches:
  - docs/performance/preview-windows-cd41f5e2/README.md
  - docs/performance/preview-windows-cd41f5e2/prepare.py
  - docs/performance/preview-windows-cd41f5e2/warm-follow-up.mjs
  - packages/db/src/preview-deployed-state.ts
  - packages/db/src/retained-json.ts
  - packages/db/test/preview-deployed-state.db.test.ts
  - packages/db/test/retained-json.unit.test.ts
---

## Decided

A Preview worker may reuse the deployed read only after locking the same resolved relations and comparing the current projection's column numbers and types. Check effective RLS for the current Role on both relations. A timed row policy can change between statements even when heap rows and the transaction snapshot stay unchanged.

## Tried and ruled out

Treating stable heap tuple identities as sufficient allowed two gaps. A constant-default replacement changed projected JSONB without rewriting the heap, and RLS could change visibility across otherwise matching reads. An ordinary SELECT from PostgreSQL catalogs can still see old metadata in a transaction whose snapshot predates the DDL.

## Watch out

Resolve attribute names to their actual PostgreSQL object addresses and types under the query locks. Charge every own JSON property name per occurrence. Equal string values do not establish shared storage. The earlier sizing evidence belongs to its measured application tree.

In the code: packages/db/src/preview-deployed-state.ts, packages/db/src/retained-json.ts, packages/db/test/preview-deployed-state.db.test.ts.
