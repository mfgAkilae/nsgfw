---
title: Read-only groups still need pinned membership when planning security rule writes
author: MfgAkilae
date: 2026-11-30
branch: feature/120-external-asg-addresses
id: l-23b6074e
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/engine/src/draft-preview.ts
  - packages/engine/src/write-plan.ts
  - packages/db/src/deployment-plan.ts
  - apps/server/test/inventory-adopt.db.test.ts
---

## Decided

Pass the Version's verified IPv4 ASG membership into both Preview and durable NSG write planning. The write order compares the old and candidate NSG rules against the same membership because an owner-managed join applies independently of the NSG write. A new pin records the observed VNet of each member subnet so a new member subnet can be absent from the base Version's subnet collection.

## Tried and ruled out

Treating successful rule translation and ARM/Terraform rendering as proof that a same-VNet External ASG can publish. Cross-VNet REST tests passed because they used literal IPs. Same-VNet Preview and the Deployment worker also evaluate Crossing flows and fail without pinned ASG membership.

## Watch out

Check same-VNet through a stored Preview and the actual offline ARM worker. Verify one NSG PUT with the reference and no ASG or NIC writes. Legacy subnet facts without known ASG compatibility use IP fallback until a Version pins capability.

In the code: packages/engine/src/draft-preview.ts, packages/engine/src/write-plan.ts, packages/db/src/deployment-plan.ts, apps/server/test/inventory-adopt.db.test.ts.
