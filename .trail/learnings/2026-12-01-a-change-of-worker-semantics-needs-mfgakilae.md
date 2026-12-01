---
title: A change of worker semantics needs a fence even when the row format stays the same
author: MfgAkilae
date: 2026-12-01
branch: fix/230-barrier-fence
id: l-b3062a6f
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - README.md
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/nsg-nic-barriers.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - docs/adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md
  - packages/db/src/deployment-lease.ts
  - packages/db/src/index.ts
---

## Decided
A change of worker semantics needs a fence even when the row format stays the same, because CI publishes an image for every merge to main and intermediate images pass every older fence. Migration 057 fences workers of 053 to 055 from barriers that wait for NSG or subnet writes (#230) with its own marker and trigger (nsgfw.nsg_barriers '057', fence_nsg_barriers()) instead of raising the 053 marker, so the 053 fence and every Terraform marker stay, and barriers after network interfaces alone stay open to older workers, which handle those the same way.

## Watch out
Previews with the new barrier forms need no reader fence as long as the console reads only plan.writes and plan.steps and the projection passes plan.barriers through unvalidated. An older API replica then shows such a Preview correctly, but not the NSG hold in the Deployment view.

In the code: packages/db/src/migrations/057-nsg-barriers.ts, packages/db/src/deployment-lease.ts, apps/server/test/nsg-nic-barriers.db.test.ts.
