---
title: Random member-step checks cap the ASG changes per interface and run the widest steps only in the perf project
author: MfgAkilae
date: 2026-12-01
branch: feat/209-member-step-scaling
id: l-332eaa44
scope: repo
status: active
src: agent
touches:
  - docs/design/translation-engine.md
  - docs/performance/member-steps-209/MEASURE.md
  - packages/engine/src/member-steps.ts
  - packages/engine/test/member-steps-equivalence.unit.test.ts
  - packages/engine/test/member-steps-property.unit.test.ts
  - packages/engine/test/member-steps.perf.test.ts
  - vitest.config.ts
---

## Decided
The random member-step check draws each dimension with its own probability: several IPv4 addresses per interface, IPv6, a second VNet with its own VirtualNetwork space, service tags, literal unions and multi-ASG rule sides, seven Managed ASGs, two pinned External ASGs, subnet changes, and interface IDs that differ in case or repeat. A template keeps at most two ASGs and changes one or two, so a pair has at most 8 atoms; the unit suite runs 120 seeds in about 7 s against the reference planner. Steps in which every interface changes all seven ASGs (NSGFW_FUZZ_WIDE=1) and 2,000 more seeds run only in the perf project, which exists only with NSGFW_BENCH=1. After the first pair above the combination limit, the grouped planner checks later class pairs only for the limit, because the step fails with that limit anyway.

## Tried and ruled out
All dimensions in every seed: about 260 ms per seed, with single seeds up to 150 s, because pairs with 9 to 12 atoms enumerate 512 to 4,096 combinations. Interfaces that change seven ASGs in the unit suite: 128 combinations per single check, 10 to 80 s per seed. Running the joint check on every class pair after a limit pair: up to 13.7 s against 1.2 s for the planner before #209.

## Watch out
The equivalence test replays only the two test files that plan member steps; a new test file that plans member steps elsewhere is not compared automatically. An interface or pinned member whose address does not parse forms a class of its own.

In the code: packages/engine/test/member-steps-random.ts, packages/engine/test/member-steps-property.unit.test.ts, packages/engine/test/member-steps-property.perf.test.ts, packages/engine/src/member-steps.ts (pair with limitOnly), vitest.config.ts.
