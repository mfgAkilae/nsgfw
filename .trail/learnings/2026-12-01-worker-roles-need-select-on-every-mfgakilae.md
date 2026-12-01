---
title: "Worker roles need SELECT on every table the adoption check reads, because PostgreSQL checks privileges when it plans"
author: MfgAkilae
date: 2026-12-01
branch: feat/207-terraform-drift-console
id: l-76c50eb8
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/openapi.ts
  - apps/server/src/terraform-drift.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/drift-adopt.db.test.ts
  - apps/server/test/drift-resolution-roles.ts
  - apps/server/test/terraform-drift.db.test.ts
  - apps/web/src/Console.tsx
  - apps/web/src/ReviewDecision.tsx
  - apps/web/src/TerraformCommit.tsx
---

## Watch out
PostgreSQL checks table privileges when it plans a statement, also for tables a subquery or an unreached branch reads. The adoption check of a Deployment (adoptionKept) reads rule_operation and object_operation besides drift_adoption, so ARM workers and Terraform stage writers need SELECT on all three, or their stage fails with "permission denied" even when no adoption exists. The Tests "under serving roles" in drift.db caught this.

## Decided
grant_terraform_drift_console_roles() derives these reads from UPDATE on arm_resource_write and INSERT on terraform_stage. Column-level grants (pg_attribute.attacl) count as grants too, because the README supports column grants for split API roles. Test fixtures call the function instead of granting by hand.

## Watch out
A Zone inserted into a test fixture after V1 breaks every Commit there ("Missing translated NSG"), because V1 pinned nsg, usage and coverage facts. Create the Zones before V1 or test the case at route level.

In the code: packages/db/src/migrations/049-terraform-drift-console.ts, scripts/grant-serving-roles.sql, apps/server/test/drift-resolution-roles.ts, packages/db/test/audit-log.db.test.ts.
