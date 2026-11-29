---
title: Bound concurrent Rule edits before they exhaust the API database pool
author: MfgAkilae
date: 2026-11-29
branch: fix/128-preview-concurrency
id: l-e6ff2022
scope: repo
status: active
src: agent
touches:
  - apps/server/src/rule-routes.ts
---

## Decided
Keep Rule PUT concurrency below the shared pool capacity and make overload explicit. The bounded queue gives requests that fit within it time to run the normal authorization and draft transaction.
## Tried and ruled out
The PostgreSQL statement timeout and a single lock did not explain the empty responses. The instrumented errors came from pg-pool acquiring connections. Successful requests still spent substantial time waiting for Preview after the mutation, so this fix does not establish the latency target.
## Watch out
A focused 20-editor wave verifies mutation correctness and pool protection. It cannot substitute for a new Full Estate SLO result.
In the code: apps/server/src/rule-routes.ts; docs/performance/preview-pool-repro.
