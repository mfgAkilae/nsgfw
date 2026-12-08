---
title: "A Deployment accepts only Drift its Version adopted or, in Terraform, its committer confirmed"
author: MfgAkilae
date: 2026-12-01
branch: feat/207-terraform-drift-console
id: l-dc09c5d6
scope: repo
status: active
replaces: l-ee57e2e5
src: agent
touches:
  - README.md
  - apps/server/src/arm-deployment.ts
  - apps/server/src/deployment-precheck.ts
  - apps/server/src/openapi.ts
  - apps/server/src/recovery-routes.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/drift-adopt.db.test.ts
  - apps/server/test/drift-resolution-roles.ts
  - apps/server/test/engine-transition.db.test.ts
  - apps/server/test/terraform-drift.db.test.ts
---

## Decided
A Deployment accepts only Drift that its own Version adopted or, in Terraform, that its committer confirmed, matched exactly. Adopt records the exact Azure difference (drift_adoption) in both modes; the Commit records the Drift hashes it confirmed per root module (terraform_commit_confirmation) together with a fingerprint of the hand edit (last commit and bytes of the Data contract file). Stage 1, the Terraform stage pre-check, and in ARM stage 2 and the write accept a resource only when Azure differs by exactly the adopted differences or the confirmed hashes of the same Version. Adopted Drift needs no Commit confirmation. A person's Version fails its stage when the contract file was edited by hand after the Commit. Recovery Confirm only records that a difference is seen and wanted; it stays Drift and opens no pull request.

## Tried and ruled out
Accepting a resource when Azure equals the target: Adopt renames a foreign rule to an nsgfw- rule, so the target never equals Azure. Accepting adoptions of earlier Versions: an identical rule added by hand later would pass unseen. Storing the confirmation only at publish: stage 1 runs before it and rejected the confirmed Drift of a resource the Commit writes.

## Watch out
A superseding Version does not inherit the adoption. A scheduled Commit, or one queued behind the Re-translation, stores the confirmation in scheduled_commit.terraform_confirmations; its run compares it with the current findings and fails with terraformConfirmationChanged, the notice naming the root modules. Tool Versions (expiry, automatic Adopt) still restore hand edits silently. The worker fence value and the migration name (049) change together when renumbered. The test fixture's stage-1 commitPrecheck is a no-op; a test of stage 1 needs restartServer with a real commitPrecheck.

In the code: packages/db/src/terraform-drift.ts (terraformConfirmedDrift, driftAdoptions, terraformUnconfirmedEdits), packages/db/src/versions.ts, apps/server/src/deployment-precheck.ts, apps/server/src/terraform-stages.ts, apps/server/src/arm-deployments.ts, packages/db/src/commit-schedules.ts, packages/db/src/migrations/049-terraform-drift-console.ts.
