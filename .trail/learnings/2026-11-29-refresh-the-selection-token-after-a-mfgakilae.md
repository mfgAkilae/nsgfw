---
title: Refresh the selection token after a local draft write before enabling Change set switching
author: MfgAkilae
date: 2026-11-29
branch: fix/182-selected-flow-ci
id: l-40d8d865
scope: repo
status: active
src: agent
touches:
  - apps/web/src/ChangeSets.tsx
  - apps/web/src/PolicySettings.tsx
  - e2e/selected-flow.spec.ts
---

## Decided
A local draft write can rotate the Change set selection token even when the Current ID stays the same. Keep selection disabled from the local draft-change event until the list refresh applies the new token.

## Tried and ruled out
Waiting for the Settings success status is insufficient. Holding the Change set list refresh in the browser reproduced a 409 on the switch Request and left the Current ID unchanged.

## Watch out
The list polls independently. The refresh guard must survive aborted list Requests and clear only when a list response is applied. Keep the server token check for cross-Session changes.

In the code: useChangeSets in apps/web/src/ChangeSets.tsx handles the refresh guard. PolicySettings dispatches the event before publishing the saved UI. e2e/selected-flow.spec.ts holds the list refresh and verifies selection after it completes.
