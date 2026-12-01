---
title: The worker drains the Recovery write gate before it withdraws auto-merge
author: MfgAkilae
date: 2026-12-01
branch: feat/218-recovery-automerge
id: l-e4bf8032
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/admin-routes.ts
  - apps/server/src/recovery-routes.ts
  - apps/server/src/terraform-github.ts
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-recovery.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/environments.db.test.ts
  - apps/server/test/terraform-drift.db.test.ts
  - apps/server/test/versions.db.test.ts
---

## Decided
The worker drains the Recovery write gate (drainRecoveryWrites) before it withdraws auto-merge or auto-complete in Recovery mode. Every path that requests auto-merge (stage, Overwrite, Bootstrap) runs inside withRecoveryWrite and holds the shared gate lock until its transaction ends, across the provider call. After the drain no step that read since=null is still running, and a later one reads since under READ COMMITTED and stops.

## Tried and ruled out
- Withdrawing without the drain: a step that passed the gate before the mode started requested auto-merge after a second worker had withdrawn it, so the pull request stayed armed for the whole mode with nothing due and nothing shown in Health. Reproduced with two workers.
- Running the withdrawal under the Environment lease: it is per Environment, hangs on an expiring owner token, and a worker that finds the lease held returns without work.

## Watch out
An arm request the client gave up on (timeout, process end) that the provider still processes can land after the withdrawal; withdrawn_at is then set and nothing retries. A merge up to 5 minutes before Recovery mode started counts as one from the mode, because the provider clock and the database clock differ; a false positive only shows the apply as Drift.

In the code: apps/server/src/terraform-github.ts (deploy, Recovery branch), apps/server/src/terraform-recovery.ts (mergedInRecovery), packages/db/src/terraform-recovery.ts, apps/server/test/terraform-drift.db.test.ts.
