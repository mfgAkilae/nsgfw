---
title: Let overlapping fixture stop requests finish the same cleanup
author: MfgAkilae
date: 2026-11-30
branch: fix/186-isolated-fixture-startup
id: l-616ccc30
scope: repo
status: active
src: agent
touches:
  - e2e/identity-server.ts
  - e2e/isolated-settings.ts
  - packages/db/test/browser-fixture-schema.db.test.ts
---

## Decided

Have every graceful stop trigger join the same pending cleanup. Give a child waiting to drop its schema the full sibling migration window before forcing it to exit.

## Tried and ruled out

The original IPC request followed by a signal ran cleanup twice. With the drop blocked by a held migration lock, the first transaction dropped the schema and the second raised 3F000. On Windows sending SIGTERM from the parent skips the JavaScript handler entirely.

## Watch out

Playwright counts fixture setup and teardown in one timeout slot. Budget for the slowest allowed setup plus the complete shutdown watchdog, with time for Node to report the exit. An IPC disconnect can also be the first stop trigger if the parent goes away.

In the code: e2e/isolated-settings.ts, e2e/identity-server.ts, e2e/fixture-process.ts, packages/db/test/browser-fixture-schema.db.test.ts.
