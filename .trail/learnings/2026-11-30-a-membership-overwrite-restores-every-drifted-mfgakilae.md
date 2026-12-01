---
title: "A membership Overwrite restores every drifted network interface of the VNet in one plan, and its locks run as definer functions because the API role cannot rea…"
author: MfgAkilae
date: 2026-11-30
branch: feat/202-asg-membership-drift
id: l-961bdc41
scope: repo
status: active
src: agent
touches:
  - apps/server/src/deployment-routes.ts
  - apps/server/test/drift-resolution-roles.ts
  - apps/server/test/membership-drift.db.test.ts
  - apps/web/src/Drift.tsx
  - apps/web/src/deployment-messages.ts
  - packages/azure/src/arm-deployment.ts
  - packages/azure/test/arm-deployment.unit.test.ts
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/arm-deployments.ts
  - packages/db/src/deployment-lease.ts
---

## Decided
- A membership Overwrite plans from all open membership Drift of the VNet (Azure state) back to the Deployed state in one member-step plan. Planning one interface against the Deployed membership of the others can lift a deny that only holds in Azure, or open a flow to an interface someone added to an ASG.
- The request stores the reviewed interfaces; dispatch refuses when the VNet's Drift differs. Audit gets one queued entry per interface.
- A membership Overwrite is locked while NSG Drift, an unfinished write or another membership Overwrite is open in the VNet; an NSG Overwrite is locked while membership Drift or membership writes are open there. Stage 2 of a Deployment waits while membership Overwrite writes are pending or inflight.
- A Managed ASG on only some IPv4 IP configurations ("partial") is planned as the opposite of the Deployed state; the first write's baseline carries `partial`, otherwise its pre-send comparison always reports Drift.

## Tried and ruled out
- Lock queries in application SQL: the API role may not read `arm_resource_write.engine_value` (split-role grants), so the requests failed with permission denied under serving roles.

## Watch out
- Pending writes of a Deployment that failed at stage 2 still lock the Overwrite (per resource already before, now per VNet too). Drift that failed stage 2 then needs a new Version before it can be overwritten. Open decision.
- A test that simulates an older worker's lease claim must set every worker marker of the lease code (inventory, peer, recovery, handover, write order, regional, 042 planner); BEFORE INSERT triggers on the lease table refuse the claim otherwise, also on upsert.

In the code: packages/db/src/member-drift.ts (memberOverwriteStates, planMemberOverwrite), packages/db/src/drift-overwrite.ts (requestOverwrite, dispatchMemberOverwrite), packages/db/src/migrations/047-asg-membership-drift.ts (member_overwrite_lock, nsg_overwrite_lock, member_overwrite_claim, member_overwrite_held), packages/db/src/arm-deployments.ts (stage 2 gate), packages/azure/src/arm-deployment.ts (nic baseline ipv6/partial), apps/server/test/membership-drift.db.test.ts.
