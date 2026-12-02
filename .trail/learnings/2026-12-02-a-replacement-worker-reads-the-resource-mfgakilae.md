---
title: A replacement worker reads the resource again when a saved ARM operation finishes during takeover
author: MfgAkilae
date: 2026-12-02
branch: fix/qa-2026-12-02-2
id: l-f2701a68
scope: repo
status: active
src: agent
touches:
  - apps/server/src/arm-deployment.ts
  - apps/server/test/versions.db.test.ts
  - packages/engine/test/placement.unit.test.ts
---

## Decided
If a recovered ARM write has a saved operation and its initial GET does not confirm the target, read the resource again after polling the operation to completion. The first GET still permits immediate confirmation when ARM's monitor lags behind the resource.

## Tried and ruled out
Reusing the takeover GET after a completed poll can send another PUT for an operation that already applied between the two reads. With the mock completing an NSG creation during the operation poll, the stale absence caused a second create-only PUT and an ETag rejection.

## Watch out
A graceful deployment sweep clears the lease owner. A takeover test must leave a non-null expired owner to exercise recovery. Keep the readback and the no-second-send assertion together.

In the code: ADR 0022, apps/server/src/arm-deployment.ts (deliver), apps/server/test/versions.db.test.ts (rechecks the NSG after an ARM operation completes during takeover).
