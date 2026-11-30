---
title: Keep the Preview snapshot usable when its captured schema name disappears
author: MfgAkilae
date: 2026-11-30
branch: fix/128-cache-namespace-fallback
id: l-83397ee1
scope: repo
status: active
src: agent
touches:
  - packages/db/src/preview-deployed-state.ts
  - packages/db/test/preview-deployed-state.db.test.ts
---

## Decided
For optional Preview reads that capture schema-qualified relation names, isolate name resolution in a savepoint inside the original repeatable-read transaction. On undefined relation or namespace, discard the cache entry, roll back the savepoint, then issue the ordinary unqualified read. Preserve other database errors.

## Tried and ruled out
Checking the current relation OID and row origins within the candidate SELECT protects against a newly visible shadow relation. It cannot handle a schema that disappeared under its old name. PostgreSQL resolves the qualified FROM before evaluating the check. All four warm/cold and metadata/payload cases failed on PostgreSQL 17.10.

## Watch out
A new top-level transaction would expose concurrent data. Commit a row on the second connection at rename time and require it to appear only on the next ordinary transaction. Cover both the metadata and payload checks.

In the code: packages/db/src/preview-deployed-state.ts and packages/db/test/preview-deployed-state.db.test.ts.
