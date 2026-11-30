---
title: "A Pre-check waiver covers all deny evaluations of one assignment on one resource, and any admin of an Affected Zone may grant it once the Change set is submitt…"
author: MfgAkilae
date: 2026-11-30
branch: feat/116-precheck-waivers
id: l-9041976d
scope: repo
status: active
replaces: l-65b58aa0
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/migrations/043-precheck-waivers.ts
  - packages/db/src/precheck-waivers.ts
  - packages/db/src/emergency.ts
  - packages/db/src/versions.ts
  - apps/web/src/PrecheckWaivers.tsx
---

## Decided
Following data-model.md and console.md, a waiver row is keyed by Change set, assignment and resource. It stores the sorted set of deny finding keys of that assignment on that resource at grant time, because an initiative assignment reports one evaluation per definition and field restrictions one per field. It applies only while the current set equals the stored one; a new or vanished evaluation blocks again. A new grant for the same assignment and resource replaces the old waiver with its own audit entry. Any admin of an Affected Zone who can see the Change set may grant or withdraw: participants in Open, approvers or admins through the Review in Submitted and Approved. Grant and withdraw never change state, Approvals or revision. The publish transaction compares a waiver digest with stage 1 and refuses a Commit whose waivers changed.

## Tried and ruled out
One waiver per deny finding key: a write with two evaluations of one assignment could never be released, because a second grant replaced the first. Limiting waivers to participants: an admin could not waive a new deny finding at the stage-1 check of a scheduled Commit of an Approved Change set.

## Watch out
Readers without waive rights and without instance read see only resource and effect; finding keys and details stay hidden from scoped co-editors of other Zones. The worker role may only read waivers and update applies and checked_at.

In the code: packages/db/src/migrations/043-precheck-waivers.ts, packages/db/src/precheck-waivers.ts, packages/db/src/emergency.ts (denyGroups, coveringWaivers), packages/db/src/versions.ts (waiver digest), apps/web/src/PrecheckWaivers.tsx.
