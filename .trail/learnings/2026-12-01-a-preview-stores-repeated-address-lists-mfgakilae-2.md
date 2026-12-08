---
title: A Preview stores repeated address lists once and keeps usage of the NSGs it changes
author: MfgAkilae
date: 2026-12-01
branch: feat/238-preview-size
id: l-1b98a6c9
scope: repo
status: active
replaces: l-26fdb50f
src: agent
touches:
  - README.md
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/preview-address-lists.db.test.ts
  - apps/server/test/rebase.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - apps/server/test/zone-flows.db.test.ts
  - docs/performance/preview-size-238/PROFILE.md
  - packages/db/src/approval-review.ts
---

## Decided
A Preview artifact stores an address list of at least 32 entries that several NSG rows repeat once, in preview.addressLists, and the rows refer to it with { list: i }. preview.usage keeps only the NSGs the Preview changes or associates. Both happen in computeDraftPreview (storedPreview), which the Preview worker and the uncached oracle both call, so the oracle stays equal by construction. The Preview projection keeps only the lists that NSG rows visible to the reader name and numbers them anew, so a scoped reader neither sees addresses of NSGs it may not read nor learns how many lists they hold; scopePreview and the console resolve the lists.

Every comparison of a stored Preview with a recomputed one passes the stored Preview through storedPreview (applyReview, reviewFolderEdit, publish in versions.ts). It leaves the compact form unchanged and turns the earlier form into it, so Previews stored before the change still submit, approve, commit and keep their schedules. Migration 056 hides Previews with addressLists from replicas without nsgfw.preview_list_reader='056' through a restrictive policy, because an older projectPreview copies fields from an explicit list, drops addressLists and would serve { list } rows without their list.

## Tried and ruled out
- Either size measure alone: shared lists brought the 2,000 interface × 200 NSG case to 10.97 MB, the narrower usage to 14.48 MB; only both reach 8.68 MB.
- Comparing stored and recomputed Previews as they are: every Preview stored before the change differs in usage, so Submit and Approve answered 409, the first Commit previewChanged, and a scheduled Commit failed and lost its schedule.

## Watch out
- Any change to the output of computeDraftPreview must pass through storedPreview in applyReview, reviewFolderEdit and publish, or every Preview stored before the deploy stops submitting and committing.
- projectPreview copies fields from an explicit list; a new field that rows depend on needs a reader fence.
- The margin is small: about 2,300 moving interfaces cross 10 MB again; managedAsgs as a join and leave difference is the next lever.
- computeDraftPreview on the rebuilt scenario matches the API bytes exactly (docs/performance/preview-size-238/profile.mjs).
- DB tests with the publication fixture and Managed ASG rules need a permission_check row for the ASG writer, or the Preview blocks with managedAsgWriterRequired.

In the code: packages/engine/src/preview-lists.ts (storedPreview, expandPreviewNsgs, visibleAddressLists), packages/engine/src/draft-preview.ts, packages/db/src/preview-projection.ts, packages/db/src/scoped-preview.ts, packages/db/src/approval-review.ts, packages/db/src/versions.ts, packages/db/src/migrations/056-preview-address-lists.ts, apps/web/src/preview-lists.ts.
