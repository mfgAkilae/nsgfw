---
title: The write history of a re-homed Zone stays with its old Environment
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-note-rehome
id: l-51680b05
scope: repo
status: active
src: agent
touches:
  - packages/db/src/rule-hit-bindings.ts
  - packages/db/src/rule-hits.ts
  - scripts/grant-serving-roles.sql
---

## Decided
Code that needs the write history of a Zone reads every Environment the Zone belonged to, taken from the history of its committed value. A re-home moves only the Deployed rows; the writes stay under the Environment that sent them.

## Tried and ruled out
Reading the current Environment only: a re-homed Zone had no dated write, so Rule hits left it out and showed the sum of the other Zones, even 0, as the complete total.
Copying the history at the re-home: the rows are the record of what an Environment sent.

## Watch out
The API role may not read the content of pending writes because of column grants. Anything that depends on it has to be computed in the worker and stored.

In the code: ruleHitBindings in packages/db/src/rule-hit-bindings.ts, resolve_inventory_flag(), column grants on arm_resource_write.engine_value in scripts/grant-serving-roles.sql.
