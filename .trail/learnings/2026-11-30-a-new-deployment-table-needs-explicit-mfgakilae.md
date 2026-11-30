---
title: "A new deployment table needs explicit grants for the split runtime roles, otherwise the worker leaves its Deployment queued"
author: MfgAkilae
date: 2026-11-30
branch: feat/122-member-steps
id: l-b12f1dca
scope: repo
status: active
src: agent
touches:
  - apps/server/test/drift-resolution-roles.ts
  - scripts/grant-serving-roles.sql
  - packages/db/src/deployment-plan.ts
---

## Decided
- Confirmed Managed ASGs and IPv4 memberships live in their own table next to the NSG and subnet Deployed state. A 039c replica reads every Deployed state row in drift, final readback and planning and would choke on network interface or ASG rows during a rolling upgrade, so the membership rows stay out of its sight.
- Every table the Deployment worker reads during planning gets a grant in three places: the migration copies the existing grants of the Deployed state table at upgrade time, the serving-role script grants it for fresh installs (roles are granted after migrate), and the split-role test helper grants it to its throwaway api and worker roles.

## Tried and ruled out
- Treating the failures as timing problems. Three parked-Overwrite and peer-wait tests stayed at "queued" instead of "waiting" because the planning query hit "permission denied" under the helper's worker role and the worker swallowed the error, so nothing in the test output pointed to grants.

## Watch out
- On this Windows machine several inventory Adopt tests exceed the default 5 s test timeout even alone (about 7 s). With a 60 s timeout they pass; they are slow, not broken.
- A Deployment that stays "queued" in a split-role test usually means a missing grant on a table that only the new planning code reads.

In the code: new table deployed_member (migration 042-asg-member-steps.ts copies deployed_state grants); scripts/grant-serving-roles.sql grants select to worker and api roles and insert, update, delete to the worker role; apps/server/test/drift-resolution-roles.ts lists deployed_member in both grant statements; failing tests were the verifyParkedOverwrite cases in apps/server/test/versions.db.test.ts; slow tests run with vitest --testTimeout=60000.
