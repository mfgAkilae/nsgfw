---
title: A private endpoint switch or a dual-stack External ASG member is adopted without Approval only after a per-NSG flow check
author: MfgAkilae
date: 2026-11-30
branch: feat/215-pe-dualstack-adopt
id: l-c84c7144
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/test/asg-auto-adopt.db.test.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - packages/db/src/index.ts
  - packages/db/src/inventory-adopt.ts
  - packages/db/src/member-adopt.ts
  - packages/db/test/published-rule-base.db.test.ts
---

## Decided
A private endpoint switch (first private endpoint enters a Zone subnet or the last leaves) and the IPv6 addresses of a new dual-stack External ASG member are adopted without Approval only after a per-NSG flow check with every ASG reference resolved to the IPv4 members the Version records. Switching NSGs may trade references for IPs if no flow opens and no deny gets weaker; every other NSG that references an External ASG with possible IPv6 matches keeps its non-IPv6 rows; IPv6 may open only for the IPv6 addresses of the joined members and only next to a reference to their ASG. The dual-stack case applies to External ASG objects without adoptMemberChanges (ADR 0008 item 4); objects with the switch are covered by #123. Migration 051 adds the operator switch pe_dualstack_adopt_enabled, off until older replicas have drained.

## Tried and ruled out
Requiring identical IPv4 rows on every non-switching NSG: the deny that the source NSG takes when the first private endpoint enters only closes, so that rule refused safe switches. Restricting the dual-stack case to adoptMemberChanges objects: #123 already adopts those joins.

## Watch out
When the last private endpoint leaves, the source-side deny drops, which per NSG weakens a deny and goes to Approval. External ASGs with a pending observation in the same poll are unsettled and go to Approval. A private endpoint switch next to a dual-stack External ASG always goes to Approval. Test subnets need asgUnsupported: false, or the engine never sets an ASG reference.

In the code: packages/engine/src/draft-preview.ts (referenceAdoptable), packages/db/src/member-adopt.ts (referenceAdopt, dualStackJoins, switchesReference), packages/db/src/inventory-adopt.ts, packages/db/src/migrations/051-pe-dualstack-adopt.ts.
