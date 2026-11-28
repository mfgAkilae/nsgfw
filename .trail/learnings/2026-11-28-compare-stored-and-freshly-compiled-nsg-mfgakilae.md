---
title: Compare stored and freshly compiled NSG rules independently of JSON object field order
author: MfgAkilae
date: 2026-11-28
branch: feat/63-editor-preview
id: l-1b0fddc4
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/package.json
  - apps/server/src/preview-pool.ts
  - apps/server/src/preview-worker.ts
  - apps/server/src/rule-routes.ts
  - apps/server/test/preview.db.test.ts
  - apps/server/tsconfig.json
  - apps/web/package.json
  - apps/web/src/Console.tsx
  - apps/web/src/DraftBar.tsx
---

## Decided

Compare NSG rule arrays structurally because PostgreSQL JSONB can return object fields in a different order from a freshly compiled target. Array order still matters for NSG rules.

## Tried and ruled out

Comparing JSON.stringify output scheduled a needless write for two identical rows whose fields had a different insertion order. The Preview then reports work on an unchanged NSG.

## Watch out

Tests that read both sides from the database can miss this. Compare a freshly built target with the same data in database key order.

In the code: packages/engine/src/write-plan.ts and the JSONB field-order regression in packages/engine/test/write-plan.unit.test.ts.
