---
title: Migrations that write the Rule Base wait for the database-wide publication lock before taking table locks
author: MfgAkilae
date: 2026-11-30
branch: integration/121-managed-asg-objects
id: l-f4aca487
scope: repo
status: active
src: agent
touches:
  - e2e/identity-server.ts
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/migrations/039c-managed-asg.ts
  - packages/db/test/published-managed-address.db.test.ts
  - packages/db/src/migrations/039a-rule-base-generation.ts
---

## Decided
The publication trigger from 039a only tries the advisory key (1314080582,69), which is shared by every schema in the database. A later migration whose first Rule Base write meets a running publication fails at once with 40001. Migration 039c therefore takes pg_advisory_xact_lock(1314080582,69) as its first statement: it waits for the publication like a publisher does, and the trigger's try-lock then succeeds re-entrantly in the same transaction.

## Tried and ruled out
A retry in the e2e fixture: the cause is in the migration, not the test. Parallel e2e fixture schemas and a real installation with a running replica both hit it.

## Watch out
The statement trigger fires even when the UPDATE touches no row. Any future migration that writes rule_base_value needs the same blocking lock first; 039a itself is released and stays unchanged.

In the code: packages/db/src/migrations/039c-managed-asg.ts (first statement of up), packages/db/src/migrations/039a-rule-base-generation.ts:34-44, packages/db/test/published-managed-address.db.test.ts.
