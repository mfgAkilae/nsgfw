---
title: "Database tests get faster by running on several runners, not by cheaper test setup"
author: MfgAkilae
date: 2026-11-30
branch: perf/ci-time
id: l-e5632bf7
scope: repo
status: active
replaces: l-1f6ced7a
src: agent
touches:
  - vitest.db-shards.ts
  - vitest.db-shard-runner.ts
  - ".github/workflows/ci.yml"
---

## Decided
Split the database tests across parallel CI jobs, each with its own PostgreSQL. Files that use the publication fixture run in every shard, which keeps every n-th test, because each of those tests builds its own schema. Any other file runs as a whole in one shard.

## Tried and ruled out
Cheaper setup per test: schema plus migrations cost about 1 s of a 5 to 8 s test, so a template database saves under 20 %. Turning off fsync changed nothing.
Files in parallel against one PostgreSQL: the tests create cluster-wide roles, take advisory locks and read pg_locks.
Whole files only, weighted by size or test count: shards ran 3.7 to 7.7 minutes, because seconds per kilobyte vary from 0.2 to 7.7 between files.

## Watch out
A test in a publication-fixture file must not rely on an earlier test of the same file. It passes locally and fails in the shard that skips the earlier one.
`vitest list` also prints tests that the shard runner skipped. Check a shard with the JSON reporter.

In the code: `vitest.db-shards.ts`, `vitest.db-shard-runner.ts`, `DB_SHARD=k/n pnpm test:db`, jobs `db` and `e2e` in `.github/workflows/ci.yml`. CI run of 30 Nov 2026: `pnpm test:db` 1969 s in one job, whole run 43 min; first split run 8 min 55 s.
