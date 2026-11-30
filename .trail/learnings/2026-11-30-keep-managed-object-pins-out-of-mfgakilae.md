---
title: Keep Managed Object pins out of legacy Instance Version Differences
author: MfgAkilae
date: 2026-11-30
branch: scratch/121-published-managed-address
id: l-6f41aa47
scope: repo
status: active
src: agent
touches:
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/migrations/039c-managed-asg.ts
  - packages/db/src/published-rule-base.ts
  - packages/db/src/rule-expiry.ts
  - packages/db/src/rule-tables.ts
  - packages/db/src/version-export.ts
  - packages/db/src/version-values.ts
  - packages/db/src/versions.ts
---

## Decided
Keep the legacy Published Address projection ID-only for Managed Objects. A 039b Instance reader returns unknown Kinds in Version Differences. Keep the pins on the same interval so the existing Generation stamp also covers pin-only changes.

## Tried and ruled out
An incompatible Kind with the complete JSON value hides the object in the older Workspace but still publishes the full value in the older Instance Difference. Enabling RLS everywhere also disables safe Warm-Hits for normal serving Roles. A new permissive policy can expand a customer's existing policies.

## Watch out
Custom policies see the physical Kind and value. In particular, a policy that excludes ordinary Addresses can admit an unknown Kind. With effective Rule Base RLS, suppress managed pins and fence Managed-dependent writes while continuing to project normal rows with the Role's policy.

In the code: packages/db/src/migrations/039c-managed-asg.ts, packages/db/src/version-values.ts, packages/db/test/published-managed-address.db.test.ts, apps/server/test/managed-asg-upgrade.db.test.ts.
