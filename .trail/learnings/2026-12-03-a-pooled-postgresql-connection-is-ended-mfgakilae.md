---
title: "A pooled PostgreSQL connection is ended after a query read timeout, and sessions probe dead clients within 30 seconds"
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 62, tokens: 326995 }
id: l-678b43e7
scope: repo
status: active
src: agent
touches:
  - BUGHUNT.md
  - apps/server/test/folder-edit-pending-preview.db.test.ts
  - packages/db/src/approval-review.ts
  - packages/db/src/rule-expiry.ts
  - apps/server/src/session-routes.ts
  - apps/server/test/api-contract.db.test.ts
  - apps/server/src/alerts.ts
  - apps/server/test/alerts.unit.test.ts
  - packages/db/src/rule-operations.ts
  - apps/server/test/database-read-timeout.db.test.ts
---

## Decided
- After pg's `query_timeout` fires on a query that was already sent, pg 8.23 keeps the query active and queues every later query behind the lost reply; Kysely releases the client without an error and pg-pool hands it out again (LIFO), so readiness and background loops fail for as long as the process runs. `openDatabase` wraps `client.query` and calls `client.end()` on "Query read timeout"; pg then destroys the socket and pg-pool drops the client on release.
- A client that vanishes without FIN/RST leaves its session idle in transaction with its row locks until TCP gives up (Linux default 7200 + 75 × 9 s). Sessions set `tcp_keepalives_idle=15`, `interval=5`, `count=3` in `onCreateConnection`, so PostgreSQL ends a dead Deployment lease holder's session (and frees the `arm_environment_lease` row lock) before the 45 s lease expires.

## Tried and ruled out
- `idle_in_transaction_session_timeout`: it would also end live transactions that wait between statements; nobody has proven that no transaction waits on ARM or HTTP mid-transaction.
- `keepAlive: true` on the client alone: it does not clear pg's stuck active query on a socket that stays open.

## Watch out
- toxiproxy 2.12's `timeout` toxic does not model a lasting half-open socket; model it with docker pause, network disconnect and delete of the proxy.
- The local relay test in `database-read-timeout.db.test.ts` cannot show the keepalive effect (the relay's kernel ACKs the probes); only packet loss in a container network shows it.

In the code: packages/db/src/index.ts `openDatabase` (`pool.on("connect")`, `onCreateConnection`); tests apps/server/test/database-read-timeout.db.test.ts and database-keepalive.db.test.ts.
