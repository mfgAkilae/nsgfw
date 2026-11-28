---
title: Check inbound enforcement on every overlapping Zone before dropping a source deny
author: MfgAkilae
date: 2026-11-28
branch: feature/54-coverage
id: l-f2545ddf
scope: repo
status: active
src: agent
touches:
  - packages/engine/README.md
  - packages/engine/src/coverage.ts
  - packages/engine/src/egress.ts
  - packages/engine/src/frame.ts
  - packages/engine/src/index.ts
  - packages/engine/src/prefixes.ts
  - packages/engine/src/private-endpoints.ts
  - packages/engine/src/types.ts
  - packages/engine/test/coverage.unit.test.ts
  - packages/engine/test/egress.unit.test.ts
---

## Decided
A source-side deny may be elided only when each overlapping managed Zone enforces that Rule on its own inbound NSG for its matching addresses. Keep the outbound deny if VNet binding or own-side pruning excluded one Zone.

## Tried and ruled out
Unioning inbound deny prefixes across all NSGs lost the destination Zone identity. Two VNets can reuse the same subnet prefix. A host bound to only one of them then looked protected on both, while the other Zone's Intra-zone default allowed a flow.

## Watch out
Test both a managed overlapping Zone and an unmanaged overlapping subnet. They are different reasons to retain a deny. In the code: packages/engine/src/egress.ts and the bound-host placement case in packages/engine/test/coverage.unit.test.ts.
