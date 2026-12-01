---
title: A Terraform Overwrite imports a hand-attached ASG association and deletes it in its next pull request
author: MfgAkilae
date: 2026-12-01
branch: feat/223-terraform-foreign-members
id: l-a6b001b7
scope: repo
status: active
replaces: l-82a42522
src: agent
touches:
  - README.md
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - docs/adr/0010-terraform-mode-data-contract-and-azure-observation.md
  - packages/contract/README.md
  - packages/db/src/terraform-drift.ts
  - scripts/grant-drift-runtime.sql
  - scripts/grant-serving-roles.sql
  - scripts/test-image.sh
---

## Decided
A Terraform root Overwrite removes a Managed ASG association that someone attached by hand in two pull requests. The first imports the association (imports.asgMemberships), and the second leaves it out so the apply deletes it. One apply cannot do both, because an import block needs its resource in the config. A membership write that adds an association Azure already shows, as its committer confirmed, imports it instead of creating it. Each stage stores its imports (terraform_stage.member_imports), so the observation replay renders the same bytes without a live read. terraformAhead counts imported keys of observed stages like timeouts, so the IPv6 refusal still holds when a newer Deployment supersedes the Overwrite after its import.

The removal stage accepts an affected network interface in two states: as the review saw it, or as the import's apply leaves it (Deployed membership plus the imported associations, "partial" allowed). Root findings keep an interface outside every Managed ASG only for an association on an IPv4 IP configuration, because no apply removes an ASG that sits on IPv6 alone. The last stage observes every reviewed interface outside every Managed ASG. Confirmed Drift whose hand-attached association no apply can delete or complete fails the stage pre-check, naming the root Overwrite, instead of running into the apply timeout.

## Tried and ruled out
- A one-time ARM write: the tool has no write identity in Terraform mode, and the Adopt case would still lack state.
- Import and delete in one pull request.
- A live read while rendering.
- Testing the import with the Terraform mock providers: Terraform 1.15.7 refuses "Cannot import resources from mock providers", and override_resource fails with "returned state contains unknown values during refresh". Only the DB tests with the fixture state model cover the import.
- Checking the removal stage against the review hash alone: a hand move between Managed ASGs closed the Overwrite after its import, because the import's apply legitimately rewrites the interface.
- Checking it only against the state after the import: the second pull request can open before the first apply ran, since an import is not observable in Azure.
- Refusing such Drift at Commit: the API role cannot read terraform_stage.files, so it cannot tell what a timed-out step put into the state.

## Watch out
- The import stage counts as observed at once. The pipeline must apply every merge in order and must not use a concurrency group that cancels or drops pending runs; otherwise the Overwrite ends with the apply timeout. A minimum wait would prove nothing and would not help a manual merge.
- The fence test in terraform-member-steps runs 052 up() again, which resets the fence function within that test.

In the code: apps/server/src/terraform-overwrite.ts (attachedByHand, importStage, dispatchRemoval, overwritePrecheck), apps/server/src/terraform-stages.ts (MemberImport, writeImports, importRefusal, attachedRefusal), packages/db/src/terraform-drift.ts, packages/db/src/migrations/055-terraform-member-imports.ts, ADR 0010.
