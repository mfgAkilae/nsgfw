---
title: "Membership Drift is Drift of the network interface with one difference per Managed ASG, and its Overwrite runs member steps from the Azure state back to the De…"
author: MfgAkilae
date: 2026-11-30
branch: feat/202-asg-membership-drift
id: l-7916dc6a
scope: repo
status: active
src: agent
touches:
  - apps/server/src/arm-deployment.ts
  - apps/server/src/recovery-differences.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - packages/azure/src/arm-deployment.ts
  - packages/azure/src/resource-changes.ts
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/arm-deployments.ts
---

## Decided
- Drift of Managed ASG membership is a resource_drift row of kind nic: one difference per Managed ASG (field applicationSecurityGroups/<asg id>, deployed and azure true, false or "partial"). A Managed ASG itself is kind asg (deleted or marker tags). The checkpoint of a network interface compares against every Managed ASG of its Environment, so a membership someone adds in Azure is Drift even for an ASG the last write did not touch.
- A network interface the tool never wrote has no Deployed row. The Drift poll finds it through the inventory (externalAsgs of Managed ASGs) and keeps its VNet, IPv4 addresses and region in resource_drift.member, because the Overwrite needs them to take it out.
- An Overwrite of membership plans with the engine from the Azure state to the Deployed state: atoms that only close go first (write overwrite/<id>/1), the others after the Settle time (write overwrite/<id>). A single step keeps the plain overwrite/<id>. Only the last step deletes the Drift and confirms the Deployed row.
- Deployment member writes now carry all Managed ASGs of the VNet in `managed`, so Stage 2 blocks a Deployment that writes a network interface someone put into another Managed ASG.
- Zones of a membership Drift are those whose prefixes hold the interface's IPv4 address, else all Zones of its VNet; the Overwrite needs the editor Role there. Private endpoint members and deleted interfaces get no Overwrite.

## Tried and ruled out
- One network interface PUT back to the Deployed membership: Azure applies the atoms in any combination, so a move between two ASGs can pass through a state that opens traffic.

## Watch out
- While a member Overwrite is pending, the Drift poll treats the interface as active and does not observe it; otherwise the intermediate state would be reported as new Drift between the steps.
- A 042 worker deletes asg and nic Drift rows on its poll (its stale cleanup only knows deployed_state); the next current poll finds them again.
- After a Handover the marker tag of a Managed ASG differs from its Deployed checkpoint, as for NSGs.

In the code: packages/db/src/member-drift.ts (checkpoints, zones, inventory members, planMemberOverwrite), packages/db/src/drift.ts (watchList, driftCheckpointMatches), packages/db/src/drift-overwrite.ts (dispatchMemberOverwrite), packages/db/src/arm-deployments.ts (overwriteFinal), packages/azure/src/arm-deployment.ts (memberDifferences), packages/db/src/migrations/047-asg-membership-drift.ts, apps/server/test/membership-drift.db.test.ts.
