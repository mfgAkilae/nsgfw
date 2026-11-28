---
title: Keep the complete Preview for Commit and apply current Roles on read
author: MfgAkilae
date: 2026-11-28
branch: t3/coverage-filter-console
id: l-69888655
scope: repo
status: active
src: agent
touches:
  - packages/db/src/draft-previews.ts
  - packages/db/src/scoped-preview.ts
  - apps/server/test/coverage.db.test.ts
---

## Decided

Keep the complete Preview as Commit evidence. Project its NSGs, writes and counts when the Author reads it. An Author can lose a group Role after a worker has finished, while the same revision and edit token remain current.

## Tried and ruled out

Using the current base Version to map a retained Preview to Zones can associate an older NSG with the wrong Zone after Rebase. Save the base Version when the worker completes its claimed revision. Resolve the old Zone bindings against the reader's current Roles.

## Watch out

A projected Preview can have zero affected Zones even though Commit needs an Editor in another Zone. Compute missing Editor Scopes from the complete Preview so the Commit bar can explain the blocker.

In the code: packages/db/src/draft-previews.ts, packages/db/src/scoped-preview.ts, apps/server/test/coverage.db.test.ts.
