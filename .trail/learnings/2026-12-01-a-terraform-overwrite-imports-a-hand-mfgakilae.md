---
title: A Terraform Overwrite imports a hand-attached ASG association and deletes it in its next pull request
author: MfgAkilae
date: 2026-12-01
branch: feat/223-terraform-foreign-members
id: l-82a42522
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/environments.db.test.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - docs/adr/0010-terraform-mode-data-contract-and-azure-observation.md
---

## Decided
A Terraform root Overwrite removes a Managed ASG association that someone attached by hand in two pull requests. The first imports the association (imports.asgMemberships), and the second leaves it out so the apply deletes it. One apply cannot do both, because an import block needs its resource in the config. A membership write that adds an association Azure already shows, as its committer confirmed, imports it instead of creating it. Each stage stores its imports (terraform_stage.member_imports), so the observation replay renders the same bytes without a live read. terraformAhead counts imported keys of observed stages like timeouts, so the IPv6 refusal still holds when a newer Deployment supersedes the Overwrite after its import.

## Tried and ruled out
- A one-time ARM write: the tool has no write identity in Terraform mode, and the Adopt case would still lack state.
- Import and delete in one pull request.
- A live read while rendering.
- Testing the import with the Terraform mock providers: Terraform 1.15.7 refuses "Cannot import resources from mock providers", and override_resource fails with "returned state contains unknown values during refresh". Only the DB tests with the fixture state model cover the import.

## Watch out
The import stage counts as observed at once, because an import changes nothing in Azure. The pipeline must apply every merge in order. If it skips the import, the Overwrite ends with the apply timeout. The fence test in terraform-member-steps runs 052 up() again, which resets the fence function within that test.

In the code: apps/server/src/terraform-overwrite.ts (attachedByHand, importStage, dispatchRemoval), apps/server/src/terraform-stages.ts (MemberImport, writeImports, importRefusal), packages/db/src/migrations/055-terraform-member-imports.ts, ADR 0010.
