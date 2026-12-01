---
title: "A column the worker writes needs its grant in both grant scripts, because they revoke after every migrate"
author: MfgAkilae
date: 2026-12-01
branch: feat/223-terraform-foreign-members
id: l-df28fe4f
scope: repo
status: active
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

## Watch out
A column the worker writes needs its grant in scripts/grant-serving-roles.sql and scripts/grant-drift-runtime.sql, not only in the migration. Both scripts run after every migrate (infra/compose/grants.sh, infra/installation/database.sh), and grant-drift-runtime.sql runs "revoke all on terraform_overwrite" before it grants a column list. Otherwise the grant from the migration is lost at the next start: terraform_overwrite.import_position from migration 055 was revoked that way, and every Terraform Overwrite failed with "permission denied for table terraform_overwrite". verify-split-roles.sql runs before grant-drift-runtime.sql in grants.sh and does not see its revoke, so test-image.sh checks such columns after the Drift runtime loop.

## Decided
DB tests run as the owner and cannot see this, so a test applies splitRoleGrants and runs the worker's UPDATE under that role.

In the code: scripts/grant-serving-roles.sql, scripts/grant-drift-runtime.sql, scripts/verify-split-roles.sql, scripts/verify-hosting-grants.sql, scripts/test-image.sh, apps/server/test/terraform-member-steps.db.test.ts.
