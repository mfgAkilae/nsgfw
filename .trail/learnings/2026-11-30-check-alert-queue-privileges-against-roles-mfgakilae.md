---
title: Check alert queue privileges against roles that already hold settings grants
author: MfgAkilae
date: 2026-11-30
branch: delivery/97-notifications-after-197
id: l-a4e95a59
scope: repo
status: active
src: agent
touches:
  - packages/db/src/migrations/039b1-alert-notifications.ts
  - scripts/grant-serving-roles.sql
  - scripts/verify-split-roles.sql
  - scripts/verify-hosting-grants.sql
---

## Decided
When adding an alert queue to an already deployed instance, derive the enqueue privilege from both the settings write and the API role's instance-marker update. Give delivery acknowledgement to roles that can update deployment status. A combined hosting role needs both capabilities.

## Tried and ruled out
The existing split worker can update instance settings too. An actual 039b upgrade preserved every ledger row and delivered an expiry alert correctly, yet the same worker also received direct queue INSERT. Testing a fresh install or just the positive delivery path missed that difference.

## Watch out
Run the migration after applying the predecessor's grants and before reapplying any current installer grants. Compare effective API, worker and combined privileges. Regranting the intended permissions at the end does not remove an extra privilege.

In the code: packages/db/src/migrations/039b1-alert-notifications.ts, scripts/grant-serving-roles.sql, scripts/verify-split-roles.sql, scripts/verify-hosting-grants.sql.
