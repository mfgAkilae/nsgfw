---
title: A Preview stores repeated address lists once and keeps usage of the NSGs it changes
author: MfgAkilae
date: 2026-12-01
branch: feat/238-preview-size
id: l-073178bc
scope: repo
status: active
replaces: l-1b98a6c9
src: agent
touches:
  - apps/server/test/preview-address-lists.db.test.ts
  - apps/web/src/DraftBar.tsx
  - apps/web/src/preview-lists.ts
  - apps/web/src/preview-messages.ts
  - apps/web/test/preview-lists.unit.test.ts
  - packages/engine/src/preview-lists.ts
  - packages/engine/test/preview-address-lists.unit.test.ts
  - docs/performance/preview-size-238/profile.mjs
  - packages/engine/src/draft-preview.ts
  - packages/db/src/preview-projection.ts
---

## Decided
A Preview artifact stores an address list of at least 32 entries that several NSG rows repeat once, in preview.addressLists, and the rows refer to it with { list: i }. preview.usage keeps only the NSGs the Preview changes or associates. Both happen in computeDraftPreview (storedPreview), which the Preview worker and the uncached oracle both call, so the oracle stays equal by construction.

The Preview projection counts list references over the rows its reader can see, puts a list named there fewer than twice back into its row and numbers the rest anew. A scoped reader therefore sees no addresses of NSGs it may not read and cannot infer that a hidden NSG holds the same list; for a reader with full access nothing changes. A reference without its list fails closed: the projection, scopePreview and storedPreview throw, and the console shows an alert instead of an empty list.

Every comparison of a stored Preview with a recomputed one passes the stored Preview through storedPreview (applyReview, reviewFolderEdit, publish in versions.ts). It leaves the compact form unchanged and turns the earlier form into it, so Previews stored before the change still submit, approve, commit and keep their schedules. Migration 056 hides Previews with addressLists from replicas without nsgfw.preview_list_reader='056' through a restrictive policy, because an older projectPreview copies fields from an explicit list, drops addressLists and would serve { list } rows without their list.

## Tried and ruled out
- Either size measure alone: shared lists brought the 2,000 interface × 200 NSG case to 10.97 MB, the narrower usage to 14.48 MB; only both reach 8.68 MB.
- Comparing stored and recomputed Previews as they are: every Preview stored before the change differs in usage, so Submit and Approve answered 409, the first Commit previewChanged, and a scheduled Commit failed and lost its schedule.
- Keeping every list a visible row names as a reference: the reference form alone told a scoped reader that an unseen NSG repeats the list.

## Watch out
- Any change to the output of computeDraftPreview must pass through storedPreview in applyReview, reviewFolderEdit and publish, or every Preview stored before the deploy stops submitting and committing.
- projectPreview copies fields from an explicit list; a new field that rows depend on needs a reader fence.
- The margin is small: about 2,300 moving interfaces cross 10 MB again; managedAsgs as a join and leave difference is the next lever.
- computeDraftPreview on the rebuilt scenario matches the API bytes exactly (docs/performance/preview-size-238/profile.mjs).
- DB tests with the publication fixture and Managed ASG rules need a permission_check row for the ASG writer, or the Preview blocks with managedAsgWriterRequired.

In the code: packages/engine/src/preview-lists.ts (storedPreview, expandPreviewNsgs, visibleAddressLists, ruleRows), packages/engine/src/draft-preview.ts, packages/db/src/preview-projection.ts, packages/db/src/scoped-preview.ts, packages/db/src/approval-review.ts, packages/db/src/versions.ts, packages/db/src/migrations/056-preview-address-lists.ts, apps/web/src/preview-lists.ts, apps/web/src/DraftBar.tsx.
