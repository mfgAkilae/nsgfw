---
title: Only Deployments whose writes an older worker held for member steps are planned again
author: MfgAkilae
date: 2026-11-30
branch: feat/122-member-steps
id: l-a2ff0fd0
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/deployment-plan.ts
  - packages/db/src/migrations/042-asg-member-steps.ts
---

## Decided
The planner re-plans a running or waiting Deployment with member steps only when one of its writes failed with "Managed ASG member steps required." (a 039c worker held it), or when the Deployment itself failed with that error. The member_steps_planned flag alone is not enough.

## Tried and ruled out
Re-planning every Deployment whose member_steps_planned is false: migration 042 adds the column with default false, so every Deployment from before 042 looked unplanned. A plain Retry after a failed subnet write then re-planned the whole Deployment, dropped its local payloads, retry history and Settle barriers, and the browser test "retries a failed subnet" ended failed with "Incomplete write plan inputs.". It failed every time on the branch and passed every time on main, so it was not a flaky test.

## Watch out
A new "already handled" column with a default applies that default to every existing row. Either backfill it in the migration or make the condition test the state it is meant to detect.

In the code: packages/db/src/deployment-plan.ts (rematerialize, member_writes_held), packages/db/src/migrations/042-asg-member-steps.ts.
