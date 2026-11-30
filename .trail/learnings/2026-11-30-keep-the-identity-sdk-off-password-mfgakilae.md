---
title: Keep the identity SDK off password-authenticated Worker startup
author: MfgAkilae
date: 2026-11-30
branch: fix/128-worker-identity-load
id: l-640725db
scope: repo
status: active
src: agent
touches:
  - packages/db/src/connection-options.ts
  - packages/db/test/connection-options.unit.test.ts
  - packages/db/src/job-queue.ts
  - apps/server/test/rule-routes.db.test.ts
---

## Decided
A Windows warning-route regression should run with its existing 30-second budget. Keep Azure Identity off the startup path for PostgreSQL password authentication. A managed-identity pool still needs one shared credential and a fresh token request per new connection.

## Tried and ruled out
The same scoped warning case timed out on main and the combined preview change. Raising only the diagnostic timeout showed that its assertions passed and its 21 Requests spent about 30 seconds in total. The route starts a new Worker per Request. Importing the full DB entry point eagerly loaded Azure Identity even for password authentication. After delaying the SDK import, the original unmodified test passed in 19.97 seconds on the combined tree.

## Watch out
This test covers repeated Worker startup with password authentication. Measure Full Estate Edit-to-ready separately. First use of managed identity still loads the SDK.

In the code: packages/db/src/connection-options.ts, packages/db/src/job-queue.ts, apps/server/test/rule-routes.db.test.ts.
