---
title: "An ASG adopted in place has no Overwrite until nsgfw marks it, and membership Overwrites count it as Deployed"
author: MfgAkilae
date: 2026-11-30
branch: feat/202-asg-membership-drift
id: l-8196da61
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/test/membership-drift.db.test.ts
  - apps/server/test/versions.db.test.ts
  - apps/web/src/Drift.tsx
  - apps/web/src/deployment-messages.ts
  - packages/db/src/drift-overwrite.ts
  - packages/db/src/drift.ts
  - packages/db/src/member-drift.ts
  - packages/model/src/deployments.ts
---

## Decided
Drift of a Managed ASG adopted in place that nsgfw has not marked yet has no Overwrite: the Drift report shows canResolve false (and a Handover hint when Azure carries another marker), the request returns 409 and dispatch refuses it. A membership Overwrite counts the adopted ASG rows in deployed_member as Deployed; the Deployment plan keeps filtering them so that its createAsg writes the marker.

## Tried and ruled out
Writing the Deployed checkpoint back as the Overwrite target: it sends nsgfw-managed-by as null and drops a marker another instance set, which bypasses the Handover of ADR 0006. Planning the membership Overwrite from the Deployment inputs alone: it plans a join that Azure already holds, and the member step fails its baseline with Drift.

## Watch out
A deleted, still unmarked adopted ASG has no way out yet: no Overwrite, and the Deployment's createAsg fails with Drift. nsg_overwrite_lock still counts this Drift, so NSG Overwrites in that VNet wait for the Handover. DB tests import @nsgfw/db from dist, so run tsc -b first.

In the code: packages/db/src/member-drift.ts (unmarkedAsgDrift, memberOverwriteStates), packages/db/src/drift-overwrite.ts, packages/db/src/drift.ts, apps/web/src/Drift.tsx.
