---
title: An end-to-end traffic oracle for the engine must leave out VirtualNetwork in Rules and flows across overlapping address spaces
author: MfgAkilae
date: 2026-12-08
branch: t3/translation-traffic-bughunt
cost: { minutes: 60, tokens: 4390 }
id: l-70aca061
scope: repo
status: active
src: agent
touches:
  - packages/engine/src/egress.ts
  - docs/design/translation-engine.md
---

## Decided

Bughunt 2026-12-08, round r01: the generated NSG rules of both sides (outbound on the source Zone, inbound on the destination Zone, Azure default rules below) were compared with a per-side model of the Rule base that has no Step 5 elision, over about 2,800 random estates and 2.5 million flows (dual-stack, Extra prefixes, Managed and External ASG objects across VNets, private endpoints incl. presence only and RouteTableEnabled, PostgreSQL Zones, Application Gateway v2, Zones outside the Internal address space, custom Internal address spaces, nested Address groups, Service groups). No difference remained outside the two classes below. Incremental translation matched full translation on 3,600 more edits of the same estates.

## Tried and ruled out

Treating these as engine bugs:
- A VirtualNetwork tag in a Rule's source above a deny: the allow lands inbound on the destination only, Step 5 drops the source Zone's outbound deny, and a destination-enforced source then gets "allow" where a strict one gets "deny". ADR 0016 says the destination decides, so this is designed, though Step 5's wording ("leaves out what changes nothing", "the same deny lands inbound there") reads stricter.
- Sources whose addresses also belong to another VNet's Object (two VNets with the same range): the far side carries only prefixes, so an allow meant for one VNet matches the other. That is H17 from the 2026-12-03 hunt.

## Watch out

An oracle that compares with a strict, unelided model reports both classes again. Leave VirtualNetwork out of Rule Objects and keep flows inside VNets that can route (no flows between two VNets that share a range), or the run drowns in known differences. A changed generator changes every seed's estate, so record the generator with each seed list.

In the code: packages/engine/src/egress.ts effectiveOutbound and entirelyInside; the harness is kept outside the repo at E:\tmp\nsgfw-hunt-2026-12-08\patches\r01\harness\ on the hunt machine (hunt-r01-e2e-oracle.ts, hunt-r01-e2e.unit.test.ts, hunt-r01-incremental.unit.test.ts).
