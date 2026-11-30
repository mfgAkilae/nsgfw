---
title: "After a Commit the workspace remounts once, because the Draft bar announces the closed draft to the Change set list"
author: MfgAkilae
date: 2026-11-30
branch: feat/116-precheck-waivers
id: l-0fc64d70
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - apps/web/src/DraftBar.tsx
  - apps/web/src/ChangeSets.tsx
  - apps/web/src/draft-events.ts
---

## Decided
After a Commit the Draft bar dispatches a DraftClosedEvent with the closed Change set ID. The Change set list clears its remembered current draft on that event, so its next load, which finds no current draft, does not remount the workspace a second time.

## Tried and ruled out
Treating the failing "Folder through Commit and Restore" browser test as flaky: it failed intermittently on main as well, and the traces showed the cause. The Restore request ended with status -1 right after a second GET of the Versions list, because the second remount unmounted the open Restore dialog and aborted its request.

## Watch out
Discarding a draft has the same pattern: the Draft bar resets, and the 5-second list poll resets again. Any new code that resets the workspace should announce the switch instead of relying on the list poll.

In the code: apps/web/src/DraftBar.tsx (published), apps/web/src/ChangeSets.tsx (useChangeSets, previousId), apps/web/src/draft-events.ts.
