---
title: "A Terraform test estate needs a content Version tag on every Deployed NSG, and DB tests run the database package from its build output"
author: MfgAkilae
date: 2026-11-30
branch: feat/201-terraform-managed-asg
id: l-fb5a1efa
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/terraform-github.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/environments.db.test.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - packages/db/src/deployment-lease.ts
  - packages/db/src/deployment-managed-asg.ts
---

## Decided
A test that deploys through the Terraform worker seeds each Deployed NSG checkpoint with an nsgfw-version tag. The Data contract renders every resource with its content Version, so a checkpoint without one makes the worker throw while it renders the step, and no pull request ever opens. The poll in the test then only reports that no pull request appeared.

## Tried and ruled out
Copying the estate from the ARM member step tests: their NSG checkpoints carry only the Zone tag. That is enough for ARM writes but breaks every Terraform step.
A negative check by editing a migration in the source tree alone: the DB tests import the database package from its build output, so the old build ran and the check passed for the wrong reason.

## Watch out
Run the web bundle before DB tests that start the app server, or every test fails with a missing index.html and the rest cascade into "schema already exists".
After any change under packages/, rebuild with tsc -b before DB tests.

In the code: apps/server/test/terraform-member-steps.db.test.ts (estate, tags {"nsgfw-zone", "nsgfw-version": "0"}), packages/contract/src/index.ts (tags, "Invalid resource content Version"), packages/db/package.json (exports ./dist/index.js), commands: corepack pnpm exec tsc -b, corepack pnpm --filter @nsgfw/web run bundle.
