---
title: Reuse the published translation within a Preview worker while reading live state afresh
author: MfgAkilae
date: 2026-11-29
branch: fix/128-preview-latency
id: l-9ce87da5
scope: repo
status: active
src: agent
touches:
  - apps/server/src/preview-worker.ts
  - apps/server/test/engine-transition.db.test.ts
  - packages/db/src/draft-previews.ts
  - packages/db/src/pinned-translation.ts
  - packages/db/test/pinned-translation.db.test.ts
---

## Decided
A Preview worker can reuse one modern published translation for the same pinned commit. Check its database, role, schema, restore and Tenant identity in the same snapshot as the job. Keep deployed state, network observations and authorization current.
## Tried and ruled out
The SQL deltas showed the most expensive repeated query was the pinned translation. A bounded worker cache dropped its calls from twenty to two in a cold wave, but one successful wave still missed the latency SLO. Do not infer a passing configuration from that reduction.
## Watch out
Use the compatibility view under older grants and bypass the cache for Legacy Versions or pending Recovery. New publication preserves the older Version facts. A storage rewrite or identity change must cause a miss.
In the code: packages/db/src/pinned-translation.ts, packages/db/src/draft-previews.ts, docs/performance/preview-latency.
