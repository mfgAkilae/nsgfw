---
title: "The browser suite needs more than 100 PostgreSQL connections, so CI raises max_connections to 300 before it"
author: MfgAkilae
date: 2026-12-08
branch: fix/bughunt-2026-12-03
cost: { minutes: 7, tokens: 172175 }
id: l-19e9b64f
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/ci.yml"
  - docs/operations-reference.md
  - BUGHUNT.md
  - packages/db/src/index.ts
  - apps/server/src/preview-pool.ts
  - packages/db/test/recovery-import-fixture.ts
---

## Decided
- The Playwright suite starts about 16 fixture servers (14 webServers plus one isolated server per worker), each with several pg pools and Preview worker threads, all against one PostgreSQL. With two workers they keep 60 to 82 connections open, almost all idle in pools (measured locally on 2026-12-08 with postgres:17-alpine). On the slower CI runner a burst reached the default limit of 100 and `instance-recovery.spec.ts:13` failed with "sorry, too many clients already" (PR #256, run 47180735499), on code that had passed the run before.
- CI sets `max_connections = 300` with `alter system`, restarts the service container and checks the value before `test:e2e`. GitHub service containers take no command arguments, so `-c max_connections` is not available there.

## Tried and ruled out
- Treating it as a flake of the one test: any connection in any fixture or test process can be the one that fails at 100.
- Smaller pools for the fixture servers: not tried. It changes concurrency in 86 browser flows and would need its own full runs on the runner.

## Watch out
- Local runs without `--workers=2` start half the cores as workers (16 on Endorian) and fail with the same message even at 100; use a container started with `-c max_connections=300`.

In the code: .github/workflows/ci.yml step "Test the console with a fresh database"; docs/operations-reference.md (local e2e); pool defaults in packages/db/src/index.ts `openDatabase` (max 10) and apps/server/src/preview-pool.ts (up to 4 worker threads, each with its own pool).
