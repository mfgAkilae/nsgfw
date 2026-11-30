---
title: "A deleted ASG member is adopted only after ARM confirms 404, and an ASG adopted in place is seeded by the worker"
author: MfgAkilae
date: 2026-11-30
branch: feat/123-asg-auto-adopt
id: l-3cc456b8
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/azure/src/deleted-resources.ts
  - packages/db/src/member-adopt.ts
  - packages/db/src/deployment-members.ts
  - packages/db/src/migrations/046-asg-auto-adopt.ts
---

## Decided
A deleted ASG member is adopted without Approval only after an ARM GET on the network interface or private endpoint answers 404; 200, 403, 5xx, a timeout or an exhausted read budget keep the member. An ASG adopted in place is seeded into deployed_member by the deployment worker before planning, not at Commit, so its first Deployment only adds the marker tag.

## Tried and ruled out
Treating a member as deleted when a complete Resource Graph read lacks it: Resource Graph has omitted an existing NIC before, and a false deletion removes the member from deny Rules without Approval and opens traffic. Seeding the adopted ASG at Commit: Commit roles may not write arm_state (since 013c), and deployed_member requires it.

## Watch out
membershipIn drops every membership to an ASG that deployed.asgs lacks, so an adopted ASG is taken out of the planning set only after memberStepStates ran. adoptMemberChanges is parsed strictly by older replicas; the operator switch asg_auto_adopt_enabled must stay off until they have drained.

In the code: packages/azure/src/deleted-resources.ts, packages/db/src/member-adopt.ts, packages/db/src/deployment-members.ts (seedAdoptedAsgs), packages/db/src/migrations/046-asg-auto-adopt.ts.
