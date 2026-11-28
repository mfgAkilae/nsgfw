---
title: Release the policy lock before retrying a busy draft author during rolling updates
author: MfgAkilae
date: 2026-11-28
branch: fix/82-rebase-review
id: l-791c03a8
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/version-routes.ts
  - apps/server/test/rebase.db.test.ts
  - packages/db/src/conflict-resolution.ts
  - packages/db/src/history-drafts.ts
  - packages/db/src/migrations/014-rebase.ts
  - packages/db/src/rebase-rules.ts
  - packages/db/src/rebase.ts
  - packages/db/src/rule-edits.ts
  - packages/db/src/rule-tables.ts
---

## Decided
A publisher that rebases every draft takes policy first and attempts the open authors' row locks without waiting. On contention it rolls back the transaction before retrying. Draft editors take author before shared policy, matching the preceding publisher. Either binary can return the recorded Version for the same Commit.

## Tried and ruled out
Waiting for an author while holding exclusive policy creates a cycle with an older publisher that already owns that row. Retrying only the failed lock inside the original transaction would keep the policy lock unavailable to the other binary.

## Watch out
The preceding publisher cannot rebase another draft. The deferred database check rejects that publication, so route draft writes and Commits to upgraded replicas during rollout. A lock-order unit test cannot observe which binary actually gets the receipt.

In the code: packages/db/src/versions.ts, packages/db/test/rolling-publication.db.test.ts. The mixed-binary PostgreSQL fixture queues both workers behind a held policy lock, then releases it while the preceding worker owns the author.
