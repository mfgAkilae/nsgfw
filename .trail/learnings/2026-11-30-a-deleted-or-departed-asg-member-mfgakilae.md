---
title: "A deleted or departed ASG member is adopted only with ARM proof, and only ASGs marked adopted in the pin are seeded"
author: MfgAkilae
date: 2026-11-30
branch: feat/123-asg-auto-adopt
id: l-f0aa12b3
scope: repo
status: active
replaces: l-3cc456b8
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/azure/src/deleted-resources.ts
  - packages/db/src/member-adopt.ts
  - packages/db/src/inventory-adopt.ts
  - packages/db/src/deployment-members.ts
  - packages/engine/src/dependencies.ts
---

## Decided
A deleted ASG member is adopted without Approval only after ARM proves it: a GET that answers 404 with ResourceNotFound or ResourceGroupNotFound. For an External ASG object with automatic adoption, joins pass automatically, but a leave needs the same proof or an IPv4 configuration without a reference to the ASG; an unproven leave goes to Approval. An ASG adopted in place is marked in its workload pin (adoptedInPlace), and only marked ASGs are seeded into deployed_member by the deployment worker before planning; the baseline expects the marker to be absent and the write checks that live.

## Tried and ruled out
Treating a member as deleted when a complete Resource Graph read lacks it, or any 404: Resource Graph has omitted existing NICs, and SubscriptionNotFound would remove every member of a moved subscription. Deriving the adoption from an untagged ASG under the generated name: someone could create such an ASG between bind and Deployment and the tool would take it over. Seeding at Commit: Commit roles may not write arm_state.

## Watch out
Comparing the switch as a?.on === b?.on counted every new object as a switch change (undefined vs false) and widened its Affected Zones; compare booleans. A dismissed or stalled automatic Adopt must not hold back the other inventory changes; the stall is measured across replaced proposals.

In the code: packages/azure/src/deleted-resources.ts, packages/db/src/member-adopt.ts, packages/db/src/inventory-adopt.ts, packages/db/src/deployment-members.ts, packages/engine/src/dependencies.ts (adoptionSwitches).
