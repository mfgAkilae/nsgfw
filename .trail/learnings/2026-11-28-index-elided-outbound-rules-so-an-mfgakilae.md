---
title: Index elided outbound Rules so an unchanged allow can reappear above an edited deny
author: MfgAkilae
date: 2026-11-28
branch: feat/55-incremental-preview
id: l-46d21573
scope: repo
status: active
src: agent
touches:
  - packages/engine/src/egress.ts
  - packages/engine/src/pipeline.ts
  - packages/engine/src/incremental.ts
  - packages/engine/test/incremental.unit.test.ts
---

## Decided
Keep the Rule IDs that reach each Zone before egress elision. Rebuilding a source NSG needs unchanged Rules that could regain an outbound row, along with the changed Rule and the rows stored for the base Version.

## Tried and ruled out
Indexing only deployed outbound rows loses a destination-enforced source's internal allow. When a later deny gains an outside destination, the deny must stay, and the unchanged allow above it must reappear to preserve first-match behaviour. Neither row had to exist in the base Version.

## Watch out
A Version without the placement index can still reuse its clean NSGs. For a dirty Zone with no index, consider every Rule when resolving candidates.

In the code: packages/engine/src/egress.ts effectiveOutbound, packages/engine/src/pipeline.ts translateTargets, and the pre-elision fixture in packages/engine/test/incremental.unit.test.ts.
