---
title: Drain older serving replicas before enabling shared Change sets
author: MfgAkilae
date: 2026-11-28
branch: t3/scope-83-sharing-fixes
id: l-1d423cff
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/audit-routes.ts
  - apps/server/src/change-set-routes.ts
  - apps/server/src/rule-routes.ts
  - apps/server/test/change-sets.db.test.ts
  - apps/web/src/ChangeSets.tsx
  - apps/web/src/Console.tsx
  - apps/web/src/DraftBar.tsx
  - apps/web/src/RuleWorkspace.tsx
  - apps/web/src/Versions.tsx
---

## Decided
Enable sharing only after every serving API and combined replica supports co-editors and earlier requests have drained. Keep private Change sets usable while the schema and serving images roll out. This separates the schema upgrade from the first pointer an earlier API cannot interpret.

## Tried and ruled out
A trigger that rejects a legacy publisher writing a co-editor token protects the write path alone. A legacy publisher can look up a receipt by the set owner before it attempts a write. It also assumes a current pointer targets its own draft.

## Watch out
Returning to an earlier serving image after activating sharing would restore the old ownership assumptions, including for retained receipts. Keep a compatible image available for rollback.

In the code: migration 023 adds instance_commit_policy.sharing_enabled, initially false. The schema owner activates it after the API switchover. Verify rolling behavior against a separately built previous commit with NSGFW_PREVIOUS_ROOT.
