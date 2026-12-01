---
title: "A hand edit's Commit confirmation is keyed to the file bytes, not to its last commit"
author: MfgAkilae
date: 2026-12-01
branch: feat/207-terraform-drift-console
id: l-7800127c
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

## Decided
The Commit confirmation of a hand-edited Data contract file is keyed only to the bytes of the file. The last commit of the file stays display metadata.

## Tried and ruled out
Keying it to the last commit and the bytes, and making the history read retryable. The Drift poll already swallows a failed history read (commit becomes null), so a confirmation stored after such a poll could never match at the stage, and a retry would heal only one direction. Equal bytes mean equal content, so the commit adds nothing to the check.

## Watch out
The stage no longer calls lastCommit for the check. Do not reintroduce the commit into the fingerprint.

In the code: terraformEditFingerprint(observed) and terraformUnconfirmedEdits in packages/db/src/terraform-drift.ts; tests it.each(["poll","stage"]) in apps/server/test/terraform-drift.db.test.ts.
