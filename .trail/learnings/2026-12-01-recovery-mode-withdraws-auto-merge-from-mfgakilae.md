---
title: Recovery mode withdraws auto-merge from the worker and distrusts merges until a run after the mode sees the pull request open
author: MfgAkilae
date: 2026-12-01
branch: feat/218-recovery-automerge
id: l-fd14fb62
scope: repo
status: active
src: agent
touches:
  - apps/server/src/terraform-recovery.ts
  - apps/server/src/terraform-github.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/src/terraform-overwrite.ts
  - packages/db/src/terraform-recovery.ts
  - packages/db/src/migrations/054-recovery-automerge.ts
---

## Decided
Withdraw auto-merge (GitHub) and auto-complete (Azure DevOps) of open stage and Overwrite pull requests in the deployment worker, keyed on the Recovery mode since time, because only the worker also sees an automatic start and a Restore. Each open pull request gets a fence row with the mode start (terraform_recovery_pull). A merged pull request with a fence row and mergedAt at or after since, or without mergedAt, fails its step or Overwrite like a foreign merge; the Deployed state stays and the apply shows as Drift. Only a run after the mode that sees the pull request still open removes the fence and decides again; ending the mode arms nothing.

## Tried and ruled out
Withdrawing only in the Recovery start route: it misses a Restore and the automatic start by checkRecovery. Trusting the head and file checks alone: a pull request merged during the mode passes both.

## Watch out
cancelAutoMerge does not report whether anything was armed, so "withdrawn" is audited also when nothing was armed; "still armed" means not yet withdrawn successfully. A merge after the mode ended but before the first run counts as a merge from the mode. Bootstrap pull requests are not covered. Migration 054 raises the Terraform fence, because a 049 worker would take such a merge as its step result.

In the code: apps/server/src/terraform-recovery.ts (withdrawAutoMerge, mergedInRecovery), apps/server/src/terraform-github.ts (due, deploy), apps/server/src/terraform-stages.ts, apps/server/src/terraform-overwrite.ts, packages/db/src/terraform-recovery.ts (armedPullRequests), packages/db/src/migrations/054-recovery-automerge.ts.
