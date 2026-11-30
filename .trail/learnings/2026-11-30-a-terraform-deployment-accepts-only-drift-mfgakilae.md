---
title: A Terraform Deployment accepts only Drift its Version adopted or its committer confirmed
author: MfgAkilae
date: 2026-11-30
branch: feat/207-terraform-drift-console
id: l-ee57e2e5
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/admin-routes.ts
  - apps/server/src/deployment-precheck.ts
  - apps/server/src/recovery-differences.ts
  - apps/server/src/recovery-routes.ts
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/src/version-routes.ts
  - apps/server/test/drift-resolution-roles.ts
  - apps/server/test/environments.db.test.ts
---

## Decided
A Terraform Deployment accepts only Drift that its own Version adopted or that its committer confirmed, matched exactly. Adopt records the exact Azure difference (drift_adoption); the Commit records the Drift hashes it confirmed per root module (terraform_commit_confirmation). Stage 1 and the Terraform stage pre-check accept a resource only when Azure differs by exactly these differences or hashes of the same Version. Adopted Drift needs no Commit confirmation.

## Tried and ruled out
Accepting a resource when Azure equals the target: Adopt renames a foreign rule to an nsgfw- rule, so the target never equals Azure. Accepting adoptions of earlier Versions: an identical rule added by hand later would pass unseen.

## Watch out
A superseding Version does not inherit the adoption. The worker fence value and the migration name (049) change together when renumbered. The test fixture's stage-1 commitPrecheck is a no-op; a test of stage 1 needs restartServer with a real commitPrecheck. Scheduled Commits cannot carry a confirmation and fail with terraformConfirmationRequired while a touched root has a hand edit or Drift.

In the code: packages/db/src/terraform-drift.ts, packages/db/src/versions.ts, apps/server/src/terraform-stages.ts, apps/server/src/deployment-precheck.ts (adoptedOnly), packages/db/src/migrations/049-terraform-drift-console.ts.
