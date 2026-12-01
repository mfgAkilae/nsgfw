---
title: A private endpoint switch or a dual-stack External ASG member is adopted without Approval only after a per-NSG flow check on settled ASGs
author: MfgAkilae
date: 2026-12-01
branch: feat/215-pe-dualstack-adopt
id: l-88481b44
scope: repo
status: active
replaces: l-c84c7144
src: agent
touches:
  - README.md
  - apps/server/test/asg-auto-adopt.db.test.ts
  - packages/db/src/inventory-adopt.ts
  - packages/db/src/member-adopt.ts
  - packages/db/src/versions.ts
  - packages/engine/src/draft-preview.ts
  - packages/engine/test/reference-adopt.unit.test.ts
  - packages/db/src/migrations/051-pe-dualstack-adopt.ts
---

## Decided
A private endpoint switch (first private endpoint enters a Zone subnet or the last leaves) and the IPv6 addresses of a new dual-stack External ASG member are adopted without Approval only after a per-NSG flow check with every ASG reference resolved to the IPv4 members the Version records. Switching NSGs may trade references for IPs if no flow opens and no deny gets weaker; NSGs that reference the External ASG keep their non-IPv6 rows and may let in only the new members' IPv6 addresses; a fallback NSG that would let the member in sends the Adopt to Approval, one that only adds denies does not. A Managed ASG with open Drift (on the ASG, or on a network interface or private endpoint whose Azure membership names it) is unsettled: if any changed NSG references it, the Adopt goes to Approval. The poll and the tool's Commit read that Drift and the operator switch pe_dualstack_adopt_enabled (migration 051), the Commit inside its transaction. The dual-stack case applies to External ASG objects without adoptMemberChanges (ADR 0008 item 4).

## Tried and ruled out
Requiring identical IPv4 rows on every non-switching NSG: the deny that the source NSG takes when the first private endpoint enters only closes. Resolving Managed ASG references to the Rule base's workloads alone: a network interface someone added in Azure would gain access when the last private endpoint leaves. Restricting the dual-stack case to adoptMemberChanges objects: #123 already adopts those.

## Watch out
When the last private endpoint leaves, the source-side deny drops, which goes to Approval. Drift is not tied to the inventory poll, so validInventoryProposal does not cover it; read it again at Commit. A stalled or dismissed automatic Adopt that carries only part of an observed change must not keep the rest out of the Approval Adopt. Test subnets need asgUnsupported: false, or the engine never sets an ASG reference.

In the code: packages/engine/src/draft-preview.ts (referenceAdoptable), packages/db/src/member-adopt.ts (referenceAdopt, driftedManagedAsgs, automaticAdoptEnvironments), packages/db/src/inventory-adopt.ts, packages/db/src/migrations/051-pe-dualstack-adopt.ts.
