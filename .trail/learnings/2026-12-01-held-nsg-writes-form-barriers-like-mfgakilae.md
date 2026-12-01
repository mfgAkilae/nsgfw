---
title: Held NSG writes form barriers like member-step boundaries but do not count as member writes
author: MfgAkilae
date: 2026-12-01
branch: feat/230-nsg-nic-edges
id: l-736c0a43
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - README.md
  - apps/server/test/terraform-member-steps.db.test.ts
  - docs/adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md
  - docs/design/translation-engine.md
  - docs/performance/member-steps-209/MEASURE.md
  - docs/performance/member-steps-209/repro/member-arm.sh
  - docs/performance/member-steps-209/repro/member-client.mjs
  - docs/performance/member-steps-209/repro/member-estate.mjs
  - docs/performance/member-steps-209/repro/member-setup.mjs
---

## Decided
NSG and subnet writes that a member step holds back are grouped like member-step boundaries: writes that wait for the same writes with the same wait (settle or privateEndpointSettle) form one group, and a group whose product exceeds its sum becomes a barrier in the format of migration 053, so no migration is needed. A Deployment stores one barrier row per Environment of the NSG writes after it.

## Watch out
A held barrier with NSG or subnet writes before it must not count as a member write in the recent query of prepareDeployment. Otherwise a superseding Version moves its Settle floor to the last NSG write, which is stricter than the edges were. The NSG writes count there on their own. With edges, a superseding plan did not inherit the Settle time of held NSG writes for joins either; this stays identical on purpose.

In the code: packages/engine/src/write-plan.ts, packages/db/src/deployment-plan.ts (barrierRows, recent), apps/server/test/nsg-nic-barriers.db.test.ts.
