---
title: Undo only the relative placements a Commit actually changed
author: MfgAkilae
date: 2026-11-28
branch: fix/80-history-review
id: l-04ad7686
scope: repo
status: active
src: agent
touches:
  - "packages/db/src/history-operations.ts#historyRules"
---

## Decided
Treat each pair of surviving Rules as a separate placement when reverting a Commit. Reverse only a pair the selected Commit actually crossed and the head still has in that order. Preserve all other pairs, including later insertions. If the required orders form a cycle, report the conflict.

## Tried and ruled out
Checking whether a moved Rule was crossed somewhere in the selected Commit and somewhere in the head conflates different neighbours. With ABC → ACB → ABC → BAC, it moved B back across A even though the selected B/C crossing was already undone.

## Watch out
A later move can use the other member of the pair as its moved ID. Looking only for later operation rows naming the selected Rule misses that case.

In the code: packages/db/src/history-operations.ts computes the relative placements. packages/db/test/history-order.unit.test.ts checks them against enumerated outcomes.
