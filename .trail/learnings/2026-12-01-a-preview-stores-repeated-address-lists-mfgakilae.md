---
title: A Preview stores repeated address lists once and keeps usage of the NSGs it changes
author: MfgAkilae
date: 2026-12-01
branch: feat/238-preview-size
id: l-26fdb50f
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/web/src/ApprovalComparison.tsx
  - apps/web/src/DraftBar.tsx
  - packages/db/src/migrations/035-scheduled-commits.ts
  - packages/db/src/preview-projection.ts
  - packages/db/src/scoped-preview.ts
  - packages/engine/src/draft-preview.ts
  - packages/engine/src/index.ts
  - packages/engine/src/preview.ts
---

## Decided
A Preview artifact stores an address list of at least 32 entries that several NSG rows repeat once, in preview.addressLists, and the rows refer to it with { list: i }. preview.usage keeps only the NSGs the Preview changes or associates. Both happen in computeDraftPreview (storedPreview), which the Preview worker and the uncached oracle both call, so the oracle stays equal by construction. The Preview projection empties every list that no NSG row visible to the reader names, so a scoped reader sees no addresses of NSGs it may not read; scopePreview and the console resolve the lists.

## Tried and ruled out
Either measure alone: shared lists brought the 2,000 interface × 200 NSG case to 10.97 MB, the narrower usage to 14.48 MB; only both reach 8.68 MB.

## Watch out
- The margin is small: the plan and managedAsgs grow by about 4.1 KB per moving interface, so about 2,300 interfaces cross 10 MB again. The next lever is managedAsgs as a join and leave difference.
- The size of a Preview can be measured without the harness: computeDraftPreview on the rebuilt scenario matches the API bytes exactly (docs/performance/preview-size-238/profile.mjs).
- DB tests with the publication fixture and Managed ASG rules need a permission_check row for the ASG writer, or the Preview blocks with managedAsgWriterRequired.

In the code: packages/engine/src/preview-lists.ts (storedPreview, expandPreviewNsgs, visibleAddressLists), packages/engine/src/draft-preview.ts, packages/db/src/preview-projection.ts, packages/db/src/scoped-preview.ts, apps/web/src/preview-lists.ts.
