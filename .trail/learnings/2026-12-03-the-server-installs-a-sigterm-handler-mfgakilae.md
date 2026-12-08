---
title: "The server installs a SIGTERM handler before its first await, because node is PID 1 in the image"
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 60, tokens: 346071 }
id: l-29716a7a
scope: repo
status: active
src: agent
touches:
  - BUGHUNT.md
  - apps/server/src/index.ts
  - apps/server/test/startup-signals.unit.test.ts
  - apps/server/test/asg-auto-adopt.db.test.ts
  - packages/db/src/alert-delivery.ts
  - apps/server/test/terraform-github.unit.test.ts
  - packages/git/src/index.ts
  - apps/server/test/expiry-proposal-principal.db.test.ts
  - packages/db/src/rule-expiry.ts
  - apps/server/test/database-connection-loss.db.test.ts
---

## Decided
main() installs an early SIGTERM/SIGINT handler (exit 143) before any await and swaps it for the graceful shutdown once the runtime is up. The migrate role relies on the early handler only; PostgreSQL rolls back the open migration transaction.

## Tried and ruled out
Only a tini/--init in the Dockerfile: compose overrides the entrypoint with start.sh (`exec node`), so it would not reach compose installs. Calling close() from the early handler: startup awaits would keep running against a closed pool and end as "Runtime failed".

## Watch out
Linux ignores SIGTERM for PID 1 without a handler, so any new startup path that awaits before the handler exists makes docker stop wait its full timeout and SIGKILL. On Windows a SIGTERM always kills, so the unit test counts the handlers instead of sending the signal.

In the code: apps/server/src/index.ts main(), apps/server/test/startup-signals.unit.test.ts.
