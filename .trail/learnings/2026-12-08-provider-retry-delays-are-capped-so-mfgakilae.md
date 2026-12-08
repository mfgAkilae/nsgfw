---
title: Provider retry delays are capped so every stored deadline ends by the year 9999 and stays readable as a JS Date
author: MfgAkilae
date: 2026-12-08
branch: t3/deployment-worker-retry-readback
cost: { minutes: 38, tokens: 55005 }
id: l-30bb197e
scope: repo
status: active
src: agent
touches:
  - packages/azure/src/read.ts
  - apps/server/test/retry-after-bound.db.test.ts
  - packages/db/src/read-budget.ts
  - packages/db/src/write-budget.ts
  - packages/git/src/azure-devops.ts
---

## Decided
A Retry-After from Azure (seconds or HTTP-date) converts to at most the time left until 9999-12-31, the same "forever" the regional write budget uses as its sentinel. Callers add the delay to the database clock and store it as a deadline (write due time, Stage 2 pre-check due time, final readback due time, regional write cooldown), and the worker later reads those back as JS Dates. Any realistic value is honoured unchanged.

## Tried and ruled out
No bound at all: a numeric Retry-After of about 10^13 seconds made PostgreSQL fail with "interval out of range" (22008), so every sweep of that Environment threw and the next lease holder repeated the throttled read. Capping at 8.64e15 ms, the bound the shared read budget already uses for its own cooldown: the stored deadline lands past the last JS Date (year 275760) and reads back as NaN.

## Watch out
The Azure DevOps client parses Retry-After on its own and has no bound either. Failures of the big deployment test file when it runs next to another test file in the same database, or next to a second vitest run, were load and advisory-lock conflicts (40001), not this change: the same tests passed alone.

In the code: packages/azure/src/read.ts (retryDelay, latestDeadline), packages/db/src/read-budget.ts (existing 8.64e15 cap), packages/db/src/write-budget.ts ('9999-12-31 UTC' sentinel), packages/git/src/azure-devops.ts:111, apps/server/test/retry-after-bound.db.test.ts.
