---
title: "A network interface that leaves every Managed ASG keeps an empty Deployed row, and publishers close holds only when they can read one"
author: MfgAkilae
date: 2026-11-30
branch: feat/122-member-steps
id: l-789ab775
scope: repo
status: active
src: agent
touches:
  - apps/server/test/member-steps.db.test.ts
  - apps/web/src/Deployments.tsx
  - apps/web/src/deployment-messages.ts
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/arm-deployments.ts
  - packages/db/src/deployment-managed-asg.ts
  - packages/db/src/deployment-members.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/deployment-views.ts
  - packages/db/src/migrations/042-asg-member-steps.ts
---

## Decided
- After a member step removes a network interface from its last Managed ASG, its Deployed membership row stays with an empty ASG list (tombstone). A write order edge in another Environment waits for that interface by hashing the Deployed value and needs the confirmation time for the Settle deadline. Deleting the row left the wait open until the next Commit.
- Planning, Preview and the pending-member filter ignore such rows. Deployment verification skips them too: a later deleted interface would otherwise fail every verification of the Environment with a 404.
- From 042 the Managed ASG hold fences 039c workers only. The 042 executor in an ARM Environment ignores it for NSG Overwrites. Overwriting membership itself stays with issue 202.
- A publisher closes open holds only when it may read holds and finds one. Roles with older grant sets have no update right on the hold table and must still publish.

## Tried and ruled out
- Treating a missing interface row as proof of an empty target in the peer confirmation view: no confirmation time for the Settle deadline, and a row missing for other reasons (Recovery, removed Environment) would confirm falsely.

## Watch out
- Any new reader of the Deployed membership table must decide how to treat rows with an empty ASG list.
- Unconditional writes to the hold table during publication broke three restricted-role DB tests (non-owner API, expiry worker).

In the code:
- Tombstone upsert and verification filter: packages/db/src/arm-deployments.ts (runWrites, verify union over deployed_member)
- Filter: confirmedMembership in packages/db/src/deployment-members.ts
- Hold override: managed_asg_overwrite_held in packages/db/src/migrations/042-asg-member-steps.ts
- Hold closing: storeManagedAsgHolds in packages/db/src/deployment-managed-asg.ts
