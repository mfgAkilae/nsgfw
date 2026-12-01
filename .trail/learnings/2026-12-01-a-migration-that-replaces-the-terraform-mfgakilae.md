---
title: A migration that replaces the Terraform dispatch fence keeps every earlier worker marker
author: MfgAkilae
date: 2026-12-01
branch: feat/201-terraform-managed-asg
id: l-7bdcf10b
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/admin-routes.ts
  - apps/server/src/arm-deployment.ts
  - apps/server/src/deployment-precheck.ts
  - apps/server/src/openapi.ts
  - apps/server/src/recovery-differences.ts
  - apps/server/src/recovery-routes.ts
  - apps/server/src/terraform-drift.ts
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
---

## Decided
Every migration that replaces fence_terraform_dispatch() keeps all earlier worker markers in its check and adds its own: 052 requires terraform_worker '049' (from 049) and terraform_members '052', not only its own marker. The deployment lease sets every marker a current worker carries (terraform_worker, terraform_providers, terraform_members, and any later ones).

## Tried and ruled out
Letting a later migration check only the markers it knows: 052 was written against the 044 marker, and since it runs after 049 it would have dropped the 049 fence and left a merged 049 worker unable to lease any Terraform Environment.

## Watch out
Branches that each add a Terraform fence are written in parallel against an older function body. When integrating them, read the final fence_terraform_dispatch() and the lease markers together and test a worker with each older marker set (environments.db and terraform-member-steps.db fence tests).

In the code: packages/db/src/migrations/044-terraform-drift.ts, 045-terraform-azure-devops.ts, 049-terraform-drift-console.ts, 052-terraform-managed-asg.ts (fence_terraform_dispatch), packages/db/src/deployment-lease.ts.
