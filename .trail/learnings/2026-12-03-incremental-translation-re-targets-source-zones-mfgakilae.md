---
title: Incremental translation re-targets source Zones of a deny when the destination Zone switches between ASG references and the IP fallback
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 32, tokens: 195507 }
id: l-a0c43573
scope: repo
status: active
src: agent
touches:
  - packages/azure/src/environment-access.ts
  - packages/db/src/audit-log.ts
  - apps/server/src/terraform-stages.ts
  - packages/engine/src/import/changed-flows.ts
  - packages/azure/src/arm-deployment.ts
  - packages/engine/src/dependencies.ts
  - GLOSSARY.md
---

## Decided
A Zone writes ASG references only without private endpoints, ASG limits or pinned endpoints. When that switches, Step 5 changes whether the Zone's inbound deny toward an ASG object counts as enforcement, so the non-strict source Zones of every deny Rule whose destination covers that Zone must be translated again. dependencies() now records such Zones and treats their deny Rules like a proof change.

## Watch out
Before the fix translateIncremental differed from a full translation after a private endpoint appeared or disappeared (outbound deny missing or left over on the source Zone). A random differential of incremental against full translation found it only with endpoint edits; keep endpoint, asgUnsupported and pinned-endpoint edits in such differentials.

In the code: packages/engine/src/dependencies.ts (writesAsgReferences, referencesSwitched), test packages/engine/test/incremental-endpoint.unit.test.ts.
