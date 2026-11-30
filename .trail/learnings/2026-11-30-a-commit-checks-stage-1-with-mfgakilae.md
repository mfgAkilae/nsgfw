---
title: A Commit checks stage 1 with the same Pre-check waiver rows whose digest it compares
author: MfgAkilae
date: 2026-11-30
branch: feat/116-precheck-waivers
id: l-ad906968
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/versions.ts
  - packages/db/src/precheck.ts
  - packages/db/src/emergency.ts
---

## Decided
A Commit reads its Pre-check waivers once. Stage 1 receives exactly those rows through the pre-check context, and the publish transaction compares the digest of the same rows. The gate never reads waivers from the database on its own during a Commit.

## Tried and ruled out
Reading the waivers before stage 1 for the digest and again inside the gate: a grant during stage 1 followed by a withdrawal produced the same digest before and after (A-B-A), so a Commit passed stage 1 on a waiver that no longer existed. A monotonic counter on the Change set would also work, but every present and future write path would have to raise it, and it needs a migration and grants; the single read needs neither.

## Watch out
The pre-check context field for waivers is required, so a new Commit caller that forgets it fails the type check. The deployment stage still reads waivers from the database, which is safe because a committed Change set accepts no waiver writes.

In the code: packages/db/src/versions.ts (checkedWaivers), packages/db/src/precheck.ts (PrecheckContext.waivers), packages/db/src/emergency.ts (waivedPolicyKeys).
