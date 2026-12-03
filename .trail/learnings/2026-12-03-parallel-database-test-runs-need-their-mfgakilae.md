---
title: "Parallel database test runs need their own database, not just their own schema"
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 8, tokens: 158355 }
id: l-cde1c3cb
scope: repo
status: active
src: agent
touches:
  - apps/server/test/nul-input.db.test.ts
  - apps/server/src/session-routes.ts
  - apps/server/test/publication-fixture.ts
---

## Decided
Run parallel targeted db test files (agents, probes) against a separate database in the same throwaway PostgreSQL container, not against the database a full test:db is using. PostgreSQL refuses U+0000 in text (22021) and jsonb (22P05); the API now answers such input with 400 instead of 500.

## Tried and ruled out
Relying on the per-file random schema and role for isolation: it is not enough. Two runs in one database collided in the fixture's beforeEach with 40001 "Concurrent Rule Base publication requires retrying the transaction".

## Watch out
The rule-base publication trigger takes an advisory lock keyed for the whole database, so any Commit in another schema of the same database blocks the fixture insert. CI is unaffected because it runs one suite at a time. A 40001 failure in publication-fixture.ts during parallel runs is this flake, not a product bug.

In the code: trigger `lock_rule_base_publication` (migration 039a) calls `pg_try_advisory_xact_lock(1314080582,69)`; fixture insert at apps/server/test/publication-fixture.ts:284. Create databases with `createdb -U postgres nsgfw_<name>` in the container and point DATABASE_URL at them. NUL mapping: error handler in apps/server/src/session-routes.ts.
