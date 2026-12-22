---
title: Rule hits count the interval at the start of the window in full
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-readers
id: l-23e07856
scope: repo
status: active
src: agent
touches:
  - packages/db/src/rule-hits.ts
  - packages/azure/src/traffic-analytics.ts
---

## Decided
The Traffic Analytics interval that contains the start of the hits window counts in full. The Deployment boundary alone decides whether a record belongs to the Rule. A Zone that cannot be read makes the total of its Rules unknown instead of too low.

## Tried and ruled out
Requiring the interval to start inside the window: a Rule in steady use always has one record across the start, so its whole total became unknown.
Filtering the query on the interval start: it silently drops records whose interval start is missing. The query counts those as incomplete, which makes the Rule unknown.

## Watch out
The interval bounds were not checked against real Traffic Analytics data; docs/design/architecture.md lists that as open.

In the code: covers() and visibleRuleHits in packages/db/src/rule-hits.ts, trafficRuleHits in packages/azure/src/traffic-analytics.ts.
