---
title: "An unmarked ASG adopted in place is dropped only on ARM proof of deletion, and an ASG is never both External and Managed"
author: MfgAkilae
date: 2026-12-01
branch: feat/217-220-adopted-asg
id: l-fcaacd77
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/admin-routes.ts
  - apps/server/test/asg-auto-adopt.db.test.ts
  - apps/server/test/membership-drift.db.test.ts
  - apps/web/src/Drift.tsx
  - apps/web/src/Health.tsx
  - apps/web/src/ObjectEditor.tsx
  - apps/web/src/admin-messages.ts
  - apps/web/src/deployment-messages.ts
  - apps/web/src/messages.ts
---

## Decided
An ASG adopted in place that nsgfw has not marked yet loses its seeded row only on ARM proof of deletion: a GET answering 404 with ResourceNotFound or ResourceGroupNotFound. Missing from the ASG listing only triggers that GET; 200, 403 and SubscriptionNotFound keep the rows. The proof removes the seeded ASG row, the ASG from the network interfaces' asgs and managed lists and its Drift row, and a running or waiting Deployment whose open createAsg expects the unmarked baseline is planned again, so it creates the ASG with the marker and joins the pinned members. An ASG is never both an External ASG object and a Managed ASG pin (made or adopted): Object edits, Rebase and conflict resolution refuse a draft that keeps both, naming both Objects. Rule bases that already hold such a pair stay valid; Health lists it, and automatic adoption and membership Overwrites of that ASG pause until one Object changes.

## Tried and ruled out
Ignoring unmarked adopted ASG Drift in nsg_overwrite_lock, as for private endpoints: the unsent createAsg of the failed Deployment holds NSG Overwrites in that VNet anyway, so the change would do nothing. Re-planning on every Retry: the re-plan depends on the state (the expected adopted row is gone), not on the Retry.

## Watch out
Older replicas do not check the deletion proof or the pair; their Retry keeps failing with Drift until a current worker holds the Environment. A test with open NSG Drift across a Retry fails at the final readback. Vitest rewrites snapshots with LF line endings.

In the code: packages/db/src/member-adopt.ts or drift paths (dropDeletedAdoptedAsgs, memberEvidenceCandidates), packages/db/src/deployment-plan.ts (adopted_asg_gone), packages/db/src/external-asg.ts (asgObjectPairs, asgPairRefusal, ruleBaseAsgPairs).
