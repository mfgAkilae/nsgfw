---
title: Large planner cases stay out of the test files the engine equivalence test imports
author: MfgAkilae
date: 2026-12-01
branch: feat/221-member-barriers
id: l-c6ab0191
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/test/member-barriers.db.test.ts
  - apps/server/test/membership-drift.db.test.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - apps/web/src/Deployments.tsx
  - apps/web/src/deployment-messages.ts
  - packages/db/src/deployment-plan.ts
  - packages/db/src/deployment-views.ts
  - packages/db/src/drift-overwrite.ts
  - packages/db/src/member-drift.ts
---

## Decided
Size guards and other large planner cases go into their own test file that the equivalence test does not import, like member-barriers-size.unit.test.ts, because otherwise the reference planner runs on them too and the engine unit run hangs for more than 10 minutes without output.

## Watch out
packages/engine/test/member-steps-equivalence.unit.test.ts imports member-steps.unit.test.ts, preview-member-writes.unit.test.ts and member-barriers.unit.test.ts through import.meta.glob and runs every planWrites call of those files through the reference planner from before #221 as well. That reference expands boundaries into pair edges, so a case with 2,000 network interfaces builds about 4 million reference edges.

In the code: packages/engine/test/member-steps-equivalence.unit.test.ts, packages/engine/test/member-barriers-size.unit.test.ts, packages/engine/test/member-scale.ts.
