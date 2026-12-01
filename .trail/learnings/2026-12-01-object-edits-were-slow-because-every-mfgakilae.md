---
title: "Object edits were slow because every Zone prefix threw an IPv6 parse error, not because of the workload catalog"
author: MfgAkilae
date: 2026-12-01
branch: feat/222-object-edit-scale
id: l-2e44050a
scope: repo
status: active
src: agent
touches:
  - packages/db/src/conflict-resolution.ts
  - packages/db/src/managed-asg.ts
  - packages/db/src/object-edits.ts
  - packages/db/src/retained-json.ts
  - packages/db/src/rule-edits.ts
  - packages/db/src/version-visibility.ts
  - packages/model/src/index.ts
  - packages/model/src/ip-literal.ts
---

## Decided
Object edits that move thousands of network interfaces were slow mainly because of the full Rule base validation in prepareObject: ipaddr.parseCIDR tries IPv6 first and throws for every IPv4 Zone prefix (932 of 1,321 ms in the profile). parseCidr now parses colon-free prefixes as IPv4 directly and falls back to ipaddr with the same error. prepareObject skips re-parsing Zones that are deeply frozen and passed zoneSchema unchanged (WeakSet), and keeps checkReferences. Object edits reuse the retained published Rule base like Rule PUTs. workloadCatalog, the Audit Zone filter and workload visibility index Zones by subnet once instead of matching Zones × interfaces.

## Tried and ruled out
Treating workloadCatalog as the main cost: about 15 % of the PUT. Caching Zones by array identity: rule-edits mutates base.zones with push, so the identity does not mark a checked array.

## Watch out
The HTTP 500 "Query read timeout" under four editors was the pg client query_timeout (4 s) while the event loop was blocked, not a PostgreSQL statement timeout. Commit latency under Docker Desktop causes PUT outliers in local measurements. The Drift poll's memberZones and seedAdoptedAsgs still scale with Zones × interfaces and members.

In the code: packages/model/src/ip-literal.ts (parseCidr), packages/db/src/object-edits.ts (prepareObject), packages/db/src/managed-asg.ts (catalogOf, workloadReader), packages/db/src/rule-edits.ts (reuseBase for object edits), docs/performance/object-edit-222/MEASURE.md.
