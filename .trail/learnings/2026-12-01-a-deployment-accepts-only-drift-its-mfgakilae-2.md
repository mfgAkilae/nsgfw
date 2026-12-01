---
title: "A Deployment accepts only Drift its Version adopted while the Change set holds it, or its Terraform committer confirmed"
author: MfgAkilae
date: 2026-12-01
branch: feat/207-terraform-drift-console
id: l-28cbc380
scope: repo
status: active
replaces: l-dc09c5d6
src: agent
touches:
  - README.md
  - apps/server/src/terraform-drift.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/drift-adopt.db.test.ts
  - apps/server/test/terraform-drift.db.test.ts
  - apps/web/src/TerraformCommit.tsx
  - apps/web/src/deployment-messages.ts
  - docs/design/console.md
  - packages/db/src/adopt-drift.ts
  - packages/db/src/migrations/049-terraform-drift-console.ts
---

## Decided
A Deployment accepts only Drift that its own Version adopted or, in Terraform, that its committer confirmed, matched exactly. Adopt records the exact Azure difference and the adopted Rule and objects (drift_adoption) in both modes; the adoption counts only while the Change set still holds them unchanged at the committed revision, and the publish transaction drops the others. The Commit records the Drift hashes it confirmed per root module (terraform_commit_confirmation) together with a fingerprint of the hand edit. Stage 1, the Terraform stage pre-check, and in ARM stage 2 and the write accept a resource only when Azure differs by exactly the adopted differences or the confirmed hashes of the same Version. The Terraform stage reads each Data contract file it writes on the base branch before it opens and merges its pull request, and fails while the last comparison was unavailable. Recovery Confirm only records that a difference is seen and wanted; it stays Drift and opens no pull request.

## Tried and ruled out
Accepting a resource when Azure equals the target: Adopt renames a foreign rule to an nsgfw- rule, so the target never equals Azure. Accepting adoptions of earlier Versions, or adoptions whose Rule the author later changed or deleted: the write would remove the foreign rule without the Overwrite dialog and audit. Storing the confirmation only at publish: stage 1 runs before it. Trusting the last Drift poll for hand edits: an edit pushed after the poll would be restored silently.

## Watch out
A superseding Version does not inherit the adoption. A scheduled Commit stores its confirmation and fails with terraformConfirmationChanged when the findings changed. Tool Versions (expiry, automatic Adopt) still restore hand edits silently. The live hand-edit check covers only paths a Drift poll has compared once, because the test fixtures leave the base branch empty after bootstrap. Server DB tests import @nsgfw/db from dist, so run tsc -b after changes in packages/db. The worker fence value and the migration name (049) change together. Stage-1 tests need restartServer with a real commitPrecheck.

In the code: packages/db/src/terraform-drift.ts (adoptionKept, driftAdoptions, terraformConfirmedDrift), packages/db/src/versions.ts (dropChangedAdoptions), apps/server/src/terraform-drift.ts (liveContractEdits), apps/server/src/terraform-stages.ts, apps/server/src/deployment-precheck.ts, packages/db/src/migrations/049-terraform-drift-console.ts.
