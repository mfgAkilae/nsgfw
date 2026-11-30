---
title: "Database tests get faster by running on several runners, not by cheaper test setup"
author: MfgAkilae
date: 2026-11-30
branch: perf/ci-time
id: l-1f6ced7a
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/ci.yml"
  - README.md
  - vitest.config.ts
---

## Decided
Split the database tests across parallel CI jobs, each with its own PostgreSQL, and keep the files of one job running one after another. Whole files go to one shard. The one file that alone took 11 of 32 minutes is shared by all shards test by test, because each of its tests builds its own schema.

## Tried and ruled out
Cheaper setup per test: creating the schema and running all migrations costs about 1 s of a 5 to 8 s test, teardown 0.15 s. The rest is the test body, so a template schema or database would save under 20 %.
Turning off fsync, synchronous_commit and full_page_writes in the test PostgreSQL: no measurable change in migration time.
Running files in parallel against one PostgreSQL: the tests create and drop cluster-wide roles, take advisory locks and read pg_locks and pg_stat_activity, so files would see each other.
Weighting files by test count instead of file size: no better. Seconds per kilobyte vary from 0.2 to 7.7 between files, so any static weight leaves the slowest shard about 30 % above the average. Only recorded timings would level them.

## Watch out
`vitest list` prints tests that a custom runner marked as skipped, so it cannot prove which tests a shard runs. Use a run with the JSON reporter.
Tests are assigned to a shard by their position in the file, not by name, so a test with a random name still runs exactly once.

In the code: `vitest.db-shards.ts` (plan, `slicedFiles`), `vitest.db-shard-runner.ts`, `DB_SHARD=k/n pnpm test:db`, jobs `db` and `e2e` in `.github/workflows/ci.yml`. Measured on the CI run of 30 Nov 2026: `pnpm test:db` 1969 s for 53 files, `versions.db.test.ts` 674 s.
