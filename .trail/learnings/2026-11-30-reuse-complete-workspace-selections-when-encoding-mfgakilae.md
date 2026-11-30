---
title: Reuse complete workspace selections when encoding the Rule PUT response
author: MfgAkilae
date: 2026-11-30
branch: scratch/128-normal-put-windows
id: l-04667188
scope: repo
status: active
src: agent
touches:
  - apps/server/src/rule-routes.ts
---

## Decided

Encode a repeated Full Estate workspace selection as a contiguous UTF-8 block after projection and slot release. Verify the exact current row sequence and its recursive immutability before reusing bytes. Compare native and candidate encodings on the same in-memory PUT object. The next GET is a separate structural comparison because PostgreSQL JSONB may reorder fields.

## Tried and ruled out

Keeping a JSON string for each immutable row looked cheaper in a sequential replay, but increased median thread CPU from 27 to 41 ms in the 20-Editor HTTP wave. The server still joined and encoded the strings. Reusing contiguous bytes for the Zone and Object selections brought the same stage to 22 ms.

## Watch out

An unchanged first row, number of rows or serialized length cannot prove visibility or ordering. A shallow-frozen draft row can still have mutable children. The paired encoding test includes UTF-8 materialization because the network response needs bytes.

In the code: apps/server/src/rule-workspace-json.ts and docs/performance/preview-latency/windows-put/.
