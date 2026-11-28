---
title: Keep the historical deployment schema and its migration ledger at the same version
author: MfgAkilae
date: 2026-11-28
branch: integration/72-regional-prechecks
id: l-ac0ab161
scope: repo
status: active
src: agent
touches:
  - apps/server/test/policy-settings.db.test.ts
  - apps/server/test/versions.db.test.ts
  - apps/web/src/zone-messages.ts
  - docs/agents/74-integration.md
  - packages/db/src/migrations/022-deployment-prechecks.ts
  - packages/db/src/versions.ts
  - packages/db/test/admin-settings-upgrade.db.test.ts
  - packages/db/test/audit-log.db.test.ts
---

## Decided
Test a historical Deployment upgrade with its schema and ledger at the same point in time. Exercise the public migrator over the live plan. Test adoption and swap with the real precheck and transport permit so an already-applied PUT can be confirmed by readback.

## Tried and ruled out
Removing just the Crossing migration entries worked when they were last in the ledger. Once later migrations were present, Kysely rejected the gap before running the upgrade. Permitting out-of-order migrations would hide a deployment error.

## Watch out
When extending the migration suffix, update the historical fixture or start it from an independently migrated historical schema. Starting a different web build while REST tests use its output can transiently remove index.html.

In the code: apps/server/test/versions.db.test.ts models the pre-020 plan. packages/db/test/audit-log.db.test.ts checks the ordered ledger and the transition from a 020-capable lease holder to 022a.
