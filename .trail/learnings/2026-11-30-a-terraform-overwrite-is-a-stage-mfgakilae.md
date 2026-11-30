---
title: "A Terraform Overwrite is a stage without writes at the last deployed Version, so older Terraform workers are fenced out"
author: MfgAkilae
date: 2026-11-30
branch: feat/112-terraform-drift
id: l-7353c787
scope: repo
status: active
src: agent
touches:
  - packages/db/src/migrations/044-terraform-drift.ts
  - packages/db/src/deployment-lease.ts
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-drift.ts
---

## Decided
Overwrite in a Terraform Environment does not create a Version or touch the Deployment. The worker adds its own terraform_stage at the Version of the last Deployment with no write IDs and writes the root's Deployed state with a new revision, so the pull request restores a hand-edited file and the apply reverts all Drift of that root. Azure observation confirms it like any stage, and a newer Deployment closes an open Overwrite pull request as superseded.

## Tried and ruled out
Letting a 040c worker pick up the stage: it runs the deployment Drift precheck on the stage and fails the Deployment because of the very Drift the Overwrite is meant to fix. Migration 044 therefore raises the Terraform worker fence to 044, like 040b and 040c did; the previous release stays ready but dispatches no Terraform during the upgrade.

## Watch out
The diff is "only the revision value" only while the Deployed state equals the last merged contract; after an apply timeout or an engine change the pull request carries the Deployed state and a larger diff. The fence value and the migration name 044 must change together if the migration is renumbered.

In the code: packages/db/src/migrations/044-terraform-drift.ts, packages/db/src/deployment-lease.ts, apps/server/src/terraform-overwrite.ts, apps/server/src/terraform-drift.ts.
