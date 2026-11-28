---
title: Use validity ranges for Version history and retain committed operations for Revert
author: MfgAkilae
date: 2026-11-28
branch: docs/44-accepted
id: l-c7000c28
scope: repo
status: active
src: agent
touches:
  - docs/design/architecture.md
---

## Decided

The map owner chose half-open validity ranges per stable key across global Versions, plus retained operations for the committed Change set revision. In the prototype the 60-key Revert lookup took 0.51 ms using the retained operations and 161 ms with a history comparison. The operations also retain authorship and touched IDs after a later edit returns a value to its earlier state.

## Tried and ruled out

Full snapshots occupied 643.8 MiB for 16 synthetic Versions. Pure deltas and validity ranges took 69.1 and 67.4 MiB. Whole-Version comparison took 391 ms with deltas and 137 ms with ranges.

## Watch out

These are warm single-reader PostgreSQL results. Do not use them as concurrent Commit timings. Keep the live observed inventory distinct from the facts recorded with a Version.

In the code: docs/adr/0030-version-history-as-validity-ranges.md, docs/design/data-model.md, and the prototype/version-storage-44 branch at e88053a.
