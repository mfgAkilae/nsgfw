---
title: Revert and Restore are refused when they touch Rules the person may not read
author: Codex-akilae-at
date: 2026-12-21
branch: fix/bughunt-20261221-integration
id: l-2bb9cade
scope: repo
status: active
src: agent
touches:
  - packages/db/src/history-drafts.ts
  - packages/engine/src/read-coverage.ts
  - packages/db/src/effective-operations.ts
  - packages/engine/src/incremental.ts
  - packages/engine/src/dependencies.ts
  - packages/engine/src/egress.ts
  - packages/db/src/retranslation.ts
  - packages/db/src/instance-recovery.ts
  - apps/server/src/recovery-handover.ts
  - packages/db/src/migrations/040-terraform-github.ts
---

## Decided
The repository owner decided on 2026-12-21: when a Revert or Restore touches Rules (or other content the read filter hides) that the person may not read, the action is refused with a clear message that names no hidden item. Before this, an editor of a single Zone could prepare a Revert of any Commit and then read the hidden Rules in full, because the prepared edits counted as that person's own edits.
The repository owner decided on 2026-12-21: the fix for the incremental translation that left out a needed source-side deny raises the engine version. The Re-translation of ADR 0028 then finds and closes gaps that stored Versions, and so Azure, may already have.
The repository owner decided on 2026-12-21: in Terraform mode the admin confirms the Handover as in ARM mode. The confirmation releases the Environment, and the new Instance ID reaches the marker tags with a stage pull request through the Data contract, because the tool never writes to Azure itself in that mode. Before this, the Handover was built for ARM only, so a Terraform Environment stayed fenced for good after a Copy.

## Tried and ruled out
Allow the action and keep the foreign Rules hidden in the draft: it needs a marker per prepared operation, so a migration, and changes to the draft, Preview, conflict and edit-count views, which would all have to handle edits their Author cannot read.
Fix the code only and spare the approvers the Re-translation: every later Version is compared with the stored one, so an existing gap stays until the affected Zone is translated again for another reason. Nobody would notice it.
Hide the Handover button and only explain the block: the Environment would stay unusable after a Copy, with a database edit as the only way out.

## Watch out
An editor with a Role on one Zone now needs someone with wider read access to revert a Commit that also changed other Zones. The tool's own automatic Reverts, such as after a rejected Emergency Commit, must keep working.

In the code: packages/db/src/history-drafts.ts (historyDraft, writeHistoryDraft), packages/engine/src/read-coverage.ts (readableRules), ownRuleEdits in packages/db/src/effective-operations.ts.
Commits in the Environments that the Re-translation changes wait until it is approved, so tell operators before the upgrade. Land all changes of the engine output in one release, because every merge to main publishes an image.

In the code: engineVersion in packages/engine/src/incremental.ts, destinationProof in packages/engine/src/dependencies.ts, effectiveOutbound in packages/engine/src/egress.ts, packages/db/src/retranslation.ts.
Between the confirmation and the apply, Azure still shows the old Instance ID. The pre-check and the Drift poll must accept the markers of the previous Instances and nothing else, and no Overwrite may write the old ID back. Older API replicas stay fenced from approving a Terraform Handover.

In the code: packages/db/src/instance-recovery.ts, apps/server/src/recovery-handover.ts, fence_terraform_handover() in packages/db/src/migrations/040-terraform-github.ts, recovery_handover_lease_guard() in packages/db/src/migrations/031-recovery-resolution.ts.
