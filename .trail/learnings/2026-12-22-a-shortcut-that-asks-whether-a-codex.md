---
title: "A shortcut that asks whether a deny can be left out must look at the packed NSG rules, not at the whole destination"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-engine
id: l-cebaed9b
scope: repo
status: active
src: agent
touches:
  - packages/engine/src/dependencies.ts
  - packages/engine/src/egress.ts
  - packages/engine/src/packing.ts
---

## Decided
Incremental translation compares, for every packed NSG rule of a Rule, whether its destination lies inside Zones. It uses the packing and the containment test of the pipeline itself, once for the IP form and once per VNet whose Zones write an ASG reference.

## Tried and ruled out
One answer per address family for the whole destination: it stays the same when one NSG rule already reached outside Zones and another one follows, so the deny stayed missing and the inventory poll adopted the fact as neutral.
One answer per object and family: it misses the second row shape (ASG reference plus IP fallback) that Zones in the VNet of an ASG write. A fuzz over 12,000 estates did not show that gap.
Packing the rows for every inspected Rule: an object edit became about 7 times slower on 20,000 Zones. Rows are now packed only when the set of addresses outside Zones differs.

## Watch out
A change to Step 5 or to the packing keys changes this proof as well. The random incremental-against-full test only covers shapes that its generator builds.

In the code: destinationProof in packages/engine/src/dependencies.ts, effectiveOutbound and sideRanges in packages/engine/src/egress.ts, packages/engine/test/incremental-random.unit.test.ts.
