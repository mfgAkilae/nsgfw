---
title: A subscription witness in Resource Graph cannot prove a subnet has no NICs
author: MfgAkilae
date: 2026-11-28
branch: feat/117-security-layers
id: l-8cef597b
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/drift-worker.ts
  - apps/server/src/network-inventory.ts
  - apps/server/src/zone-openapi.ts
  - apps/server/test/drift.db.test.ts
  - apps/web/src/ZoneRules.tsx
  - apps/web/src/ZoneSecurityBands.tsx
  - apps/web/src/zone-messages.ts
  - e2e/drift-fixture.ts
  - e2e/security-layers.spec.ts
---

## Decided
Prove NIC layer coverage with an explicit ARM Subnet IP configuration list and matching NIC readbacks. Follow ARM IP configuration pages when the parent NIC contains references only. Represent uncertain AVNM applicability separately for each Subnet, including mixed Private Endpoint traffic. Once Environment membership is verified, each ARM operation establishes its own access.

## Tried and ruled out
An ARG result with a valid subscription witness still omitted a NIC referenced by ARM. The Reader role bundle also made an AVNM-only denial block otherwise readable NIC facts.

## Watch out
An omitted IP configuration collection, unresolved delegated profiles, or inconsistent identities leave coverage unavailable. Provider configuration and Subnet links are observations, without data-plane confirmation. Application Gateway isolation requires the observed gateway property.

In the code: packages/azure/src/security-layers.ts, packages/db/src/security-layers.ts, and the local HTTP provider in packages/azure/test/drift-fixture.ts.
