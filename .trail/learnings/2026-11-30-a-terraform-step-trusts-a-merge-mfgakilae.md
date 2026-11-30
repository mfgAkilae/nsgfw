---
title: "A Terraform step trusts a merge only after checking its head and changed files, and Azure DevOps waits for an operator switch"
author: MfgAkilae
date: 2026-11-30
branch: feat/114-terraform-azure-devops
id: l-77c11562
scope: repo
status: active
src: agent
touches:
  - apps/server/src/terraform-stages.ts
  - packages/git/src/index.ts
  - packages/git/src/azure-devops.ts
  - packages/db/src/migrations/045-terraform-azure-devops.ts
---

## Decided
Azure DevOps keeps auto-complete set after a push, so the Terraform stage watch never trusts the merge on its own. For both providers it cancels auto-merge and closes a pull request whose branch moved after publication, and it fails the step when the merge has another head or changes files outside the step. A merge that cannot be verified (no merge commit, an incomplete tree listing) fails the step; only transient provider errors retry. New Azure DevOps Environments wait for an operator switch, instance_commit_policy.azure_devops_enabled, set once every replica runs the release, like sharing_enabled for shared Change sets.

## Tried and ruled out
Trusting the contract bytes at the merge commit: they cover only the step's files, so an extra .tf file merged under the Tool identity's auto-complete went unnoticed. The 039c session-marker pattern for the rollout: it fences old workers from new rows but cannot tell whether older API replicas still run, and those replicas fail every Commit of the tenant once an Azure DevOps Environment exists.

## Watch out
lastMergeSourceCommit lags behind a push until Azure DevOps recomputes the merge, so the adapter reads the branch ref before it completes or sets auto-complete. The Bootstrap pull request does not run the changed-files check yet.

In the code: apps/server/src/terraform-stages.ts (foreignMerge), packages/git/src/index.ts (changedFiles, UnverifiableRevision), packages/git/src/azure-devops.ts, packages/db/src/migrations/045-terraform-azure-devops.ts.
