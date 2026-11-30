---
title: Keep sibling fixture schemas available during migration introspection
author: MfgAkilae
date: 2026-11-30
branch: fix/186-isolated-fixture-startup
id: l-c46117f3
scope: repo
status: active
src: agent
touches:
  - e2e/audit-log.spec.ts
  - e2e/identity-server.ts
---

## Decided

Coordinate browser fixture migrations with schema teardown across processes. Each fixture keeps its own schema and drops it as soon as its work finishes.

## Tried and ruled out

The missing schema names in the CI logs belong to the other worker: Inbox startup failed on a Settings schema, and Recovery startup failed on two Inbox schemas. The CI workflow creates one fresh database before Playwright starts. Changing its database setup or retrying fixture startup leaves the same teardown race possible.

## Watch out

Kysely checks its migration ledger by introspecting every visible schema, including siblings outside the connection search_path. A concurrent committed DROP can invalidate a name within that catalog snapshot. Queue fixture teardown, including audit queue schema cleanup, behind in-flight migration introspection.

In the code: e2e/identity-server.ts, e2e/audit-log.spec.ts, PostgreSQL 3F000 in PostgresIntrospector.getTables.
