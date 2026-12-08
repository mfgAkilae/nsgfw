---
title: A migration that replaces the Terraform dispatch fence keeps every earlier worker marker
author: MfgAkilae
date: 2026-12-01
branch: feat/223-terraform-foreign-members
id: l-fdfde9c2
scope: repo
status: active
replaces: l-7bdcf10b
src: agent
touches:
  - ".github/workflows/ci.yml"
  - GLOSSARY.md
  - README.md
  - apps/server/src/admin-routes.ts
  - apps/server/src/config.ts
  - apps/server/src/index.ts
  - apps/server/src/openapi.ts
  - apps/server/src/rule-routes.ts
  - apps/server/src/session-routes.ts
  - apps/server/src/terraform-drift.ts
---

## Decided
Every migration that replaces fence_terraform_dispatch() keeps all earlier worker markers in its check and adds or raises its own. Since 055 the fence requires terraform_worker '054', terraform_members '052', terraform_imports '055' and, for a non-GitHub provider, terraform_providers '045'. The deployment lease sets every marker a current worker carries. The migration that last replaced the fence exports it as fenceTerraformDispatch(), and the test that reruns 052 restores the newest fence with it, because otherwise the rerun puts back 052's fence and no current worker can lease.

## Tried and ruled out
Letting a later migration check only the markers it knows: 052 was written against the 044 marker, and since it runs after 049 it would have dropped the 049 fence and left a merged 049 worker unable to lease any Terraform Environment. 054 was written against 049 the same way and would have dropped the 052 fence.

## Watch out
Branches that each add a Terraform fence are written in parallel against an older function body. When integrating them, read the final fence_terraform_dispatch() and the lease markers together and test a worker with each older marker set on GitHub and Azure DevOps (environments.db and terraform-member-steps.db fence tests). A test that reviews a second Overwrite after a change to the base branch must make the throttled contract check due again (it runs at most once a minute), or the Overwrite fails with "The Data contract changed after the review".

In the code: packages/db/src/migrations/044-terraform-drift.ts, 045, 049, 052, 054-recovery-automerge.ts, 055-terraform-member-imports.ts (fence_terraform_dispatch, fenceTerraformDispatch), packages/db/src/deployment-lease.ts, apps/server/test/environments.db.test.ts, apps/server/test/terraform-member-steps.db.test.ts.
