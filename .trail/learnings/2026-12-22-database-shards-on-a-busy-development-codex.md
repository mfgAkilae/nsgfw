---
title: "Database shards on a busy development host fail on time limits, so CI gives the verdict"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-note-dbrun
id: l-5b92e1b7
scope: repo
status: active
src: agent
touches:
  - vitest.db-shards.ts
  - vitest.config.ts
---

## Decided
A full database run on a shared host is only a hint. The verdict comes from CI, where every shard has a runner of its own. Locally run the files that a change touches, one or two at a time.

## Tried and ruled out
All seven shards at once on 12 cores, each with its own PostgreSQL: 20 tests failed, all of them passed alone.
Two shards at once with a test limit of 30 seconds while an Android build used the same host: setup hooks (10 s), Previews that were not ready in time, and tests with limits of their own still failed.

## Watch out
A test that timed out leaves its schema behind, so the next ones of the file fail with "schema already exists" or a deadlock at the clean-up. Look for the first failure. The five second default does not reach hooks or tests that set a limit; raise --hookTimeout too.

In the code: DB_SHARD=k/7, vitest run --project db <file> --testTimeout=30000 --hookTimeout=60000, apps/server/test/publication-fixture.ts.
