---
title: A test file that imports other test files sets their timeout in a hoisted block
author: MfgAkilae
date: 2026-12-01
branch: feat/221-member-barriers
id: l-70d6b5d8
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/membership-drift.db.test.ts
  - packages/db/src/arm-deployments.ts
  - packages/db/src/arm-write-waits.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/index.ts
  - packages/engine/test/member-steps-equivalence.unit.test.ts
---

## Decided
The engine equivalence test sets its timeout with vi.setConfig({ testTimeout: 60_000 }) inside vi.hoisted, because vitest fixes a test's timeout when the test is defined (options.timeout ?? runner.config.testTimeout in @vitest/runner 4.1.12), and the files that import.meta.glob(..., { eager: true }) pulls in define their tests before the body of the importing file runs.

## Tried and ruled out
vi.setConfig at the top of the file body: the imported tests were already defined and kept 5 s, so the 4,096-combination case timed out in CI at 5.1 s.

## Watch out
Check that such a timeout reaches the imported tests with a probe value of 1 ms: the imported tests must then fail on the timeout.

In the code: packages/engine/test/member-steps-equivalence.unit.test.ts.
