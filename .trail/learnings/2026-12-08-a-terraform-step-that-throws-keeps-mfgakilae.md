---
title: "A Terraform step that throws keeps its lease for 45 seconds, so a retry test must expire the lease before the next worker run"
author: MfgAkilae
date: 2026-12-08
branch: t3/bughunt-contract-merge-terraform
cost: { minutes: 28, tokens: 287014 }
id: l-4d53817a
scope: repo
status: active
src: agent
touches:
  - apps/server/test/terraform-drift.db.test.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/src/terraform-overwrite.ts
  - packages/db/src/deployment-lease.ts
  - packages/db/src/terraform-drift.ts
  - packages/git/src/index.ts
  - packages/db/src/drift.ts
  - packages/git/src/azure-devops.ts
  - apps/server/src/terraform-github.ts
  - packages/db/src/instance-recovery.ts
---

## Decided
A Terraform step records the restore of an unconfirmed hand edit even when the provider returns a pull request that an earlier, rolled-back run opened: beforeCreate does not run then, so the worker computes the restored paths once after publish. The apply timeout of a merged step or Overwrite starts when nsgfw sees the merge, not at the provider's mergedAt, so a worker that was down longer than the timeout still reads Azure once.

## Tried and ruled out
Testing the rollback with three plain deploy() calls: the third call was a silent no-op and the test went red for the wrong reason. withDeploymentLease releases the lease only after a successful run; after a thrown error the owner stays until expires_at (45 s), and the next deploy() cannot claim it.

## Watch out
A db test that makes a worker run throw and then expects the next run to act must set arm_environment_lease.expires_at to now() first, like a second worker after 45 s. The step runs inside withRecoveryWrite's transaction, so anything audited after git.publish rolls back with a later provider error while the pull request stays open.

In the code: apps/server/src/terraform-stages.ts (terraformStep, unconfirmedRestores, merged_at update), apps/server/src/terraform-overwrite.ts (publishOverwrite merged_at), packages/db/src/deployment-lease.ts (withDeploymentLease), apps/server/test/terraform-drift.db.test.ts ("rolls back after the pull request opened", "saw only after the apply timeout").
