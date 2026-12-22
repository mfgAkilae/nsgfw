---
title: "Going back to an older image works for the schema and the grants, but not across a raised job queue schema"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-install
id: l-4d682137
scope: repo
status: active
src: agent
touches:
  - packages/db/src/index.ts
  - infra/compose/README.md
  - infra/installation/README.md
  - infra/installation/main.tf
---

## Decided
The migrate role accepts a database that is newer than its image: every own migration is applied and every unknown name sorts after the newest own one. A renamed or missing migration still fails. This works from the first release that contains the change.

## Tried and ruled out
Checking the second apply of the Azure installer with mocked Terraform tests: their state starts empty, so they never show what a second apply clears. The locked provider binary shows it offline, when it gets a fake token from a loopback server, a dead proxy and a prior state with the value that Azure assigned.

## Watch out
pg-boss compares its schema version for equality when the worker starts, and the migrate role of an older image does not report the difference. A release that raises the pg-boss schema cannot be rolled back for the worker without a database restore. For the installer, look for attributes that are optional and not computed in the provider schema.

In the code: migrate() in packages/db/src/index.ts, PlanResourceChange, ignore_changes in infra/installation/main.tf and identity.tf, docs/runbooks/backup-recovery-exit.md.
