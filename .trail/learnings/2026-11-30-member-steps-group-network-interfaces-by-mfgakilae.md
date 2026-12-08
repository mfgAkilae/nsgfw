---
title: Member steps group network interfaces by the address sets that contain them; an NSG rule side counts as one set
author: MfgAkilae
date: 2026-11-30
branch: feat/209-member-step-scaling
id: l-4e155a28
scope: repo
status: active
src: agent
touches:
  - packages/engine/src/member-steps.ts
  - vitest.config.ts
---

## Decided
The member-step planner groups network interfaces into classes: the same Deployed and target ASGs, and IPv4 addresses inside the same subnets, VirtualNetwork-local spaces, unions of literals per NSG rule side and pinned External ASG member lists. The single check, the pair check and the boundary test run once per class or class pair; only a failing class is checked interface by interface, so writes, steps, edges, waits, witnesses and failures stay identical to the previous planner. A reference copy of the previous planner in packages/engine/test/reference proves this on every engine example and on seeded random cases.

## Tried and ruled out
One range set per literal address: with the IP fallback every member IP becomes its own class, and the pilot with 2,000 interfaces took 19.8 s instead of 1.75 s.

## Watch out
Boundary edges stay quadratic as output when the interface's own NSG references both ASGs and leave and join land in separate steps: 4 million edges at 2,000 interfaces, too large for the Preview JSON. That needs a barrier representation in the plan (ADR 0024). Object edits at the design target are slower than the planner (workloadCatalog). The perf project (packages/**/*.perf.test.ts) does not run in CI.

In the code: packages/engine/src/member-steps.ts (memberClasses), packages/engine/test/member-steps-equivalence.unit.test.ts, packages/engine/test/member-steps-property.unit.test.ts, docs/performance/member-steps-209/MEASURE.md.
