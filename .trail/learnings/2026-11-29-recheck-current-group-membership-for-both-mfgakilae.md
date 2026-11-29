---
title: Recheck current group membership for both review decisions
author: MfgAkilae
date: 2026-11-29
id: l-56fa07e5
scope: repo
status: active
src: agent
touches:
  - apps/server/test/approval.db.test.ts
  - packages/db/src/approval-review.ts
---

## Decided
Use the freshest verified directory membership for Approve and Reject when checking Review authority under the access lock. A second Session can already have refreshed the Principal while the first Session is still valid. A rejected decision changes the submitted Change set and its Approvals.

## Tried and ruled out
Checking membership only when rendering the review or calculating an Approval does not protect a later Reject. The regression returned HTTP 204 after an independently refreshed directory result had taken away the Approver role.

## Watch out
Test grant loss with two Sessions of the same Principal. Check both the HTTP result and persistence of the Submission. Changing only a direct Role assignment on one Session misses the difference between the two membership sources.

In the code: packages/db/src/approval-review.ts and apps/server/test/approval.db.test.ts (scoped Approval after revocation).
