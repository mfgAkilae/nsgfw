---
title: Test a lost delivery acknowledgement by stopping an isolated worker
author: MfgAkilae
date: 2026-11-30
branch: t3/alert-channel-notifications
id: l-6a06ee65
scope: repo
status: active
src: agent
touches:
  - apps/server/package.json
  - apps/server/src/admin-routes.ts
  - apps/server/src/alerts.ts
  - apps/server/src/identity.ts
  - apps/server/src/index.ts
  - apps/server/test/alert-fixture.ts
  - apps/server/test/alerts.db.test.ts
  - apps/server/test/drift.db.test.ts
  - apps/server/test/interrupted-alert.mjs
  - apps/server/test/inventory-adopt.db.test.ts
---

## Decided
Stop an isolated worker after the fake receiver accepts a message and before the worker records the acknowledgement. Let the next worker claim the row and assert the same delivery ID.

## Tried and ruled out
Terminating the PostgreSQL backend from the fixture produced the expected database rollback but also emitted an unhandled pg client error in the Vitest process. Passing assertions under that arrangement did not give a clean test exit.

## Watch out
Register the message listener before waiting for the fake receiver and terminate the worker in a finally block. A timeout should fail the test without leaving a worker or row lock behind.

In the code: apps/server/test/interrupted-alert.mjs and the unacknowledged delivery test in apps/server/test/alerts.db.test.ts.
