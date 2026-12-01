---
title: "A Terraform pre-check treats interfaces the Terraform state holds differently as written, read from the last clean observed stage"
author: MfgAkilae
date: 2026-12-01
branch: feat/236-ahead-walk
id: l-c44c0fe1
scope: repo
status: active
replaces: l-1187c715
src: agent
touches:
  - apps/server/src/terraform-stages.ts
  - apps/server/test/terraform-ahead.db.test.ts
  - apps/server/src/terraform-overwrite.ts
---

## Decided
A Terraform pre-check (stage and Overwrite) treats every network interface whose association in the Terraform state, as reconstructed from merged steps that ended in applyTimeout or imported, differs from the stage's Data contract file as written by the apply. The azurerm association then rewrites that interface and copies ASGs that sit only on IPv6 onto IPv4, so such an interface with a foreign IPv6-only ASG refuses the step. Without a confirmed membership the interface gets only this IPv6 check, not a Drift refusal.

The ahead state is read per root path, starting at the last observed stage of that path without imports (#236). observeStage renders Deployed plus the stage's writes again and requires the same bytes as the stage's file before it sets observed, so at that point the Terraform state and the Deployed state both hold that file, and only the timed-out and importing stages after it can set them apart. Import stages, which count as observed at merge, never serve as the bound. Keys whose last change was a timeout or import before the bound drop out; no consumer acts on such an entry (attachedRefusal, writeImports and attachedByHand read only ahead true against Deployed false; aheadAsTarget needs ahead equal to the target and unequal to the baseline; aheadWrites marks a dropped key only for an interface the step writes itself).

## Tried and ruled out
- Calling ipv6UnionRefusal with written=true and no baseline: createAsg writes have a null member baseline, so the function read the ASG as a network interface and threw "Missing network interface IP configurations"; ipv6CopyRefusal checks these interfaces instead.
- Refusing such an interface as Drift: no Drift poll, Version or Overwrite could ever clear it, so the root would stay blocked.
- Merging the ahead state of all paths: after a pathPattern move the old path's entry accepted a hand-made join.
- Keeping the result bit-identical to the walk from the first timeout: it has to carry old timeout keys forever, so every call read and parsed the root's whole history after the first import (2.9 s at 300 stages with 2,000 interfaces, against 3 to 24 ms now).

## Watch out
- Deployed equals the bound's file only when the bound is observed. Writers outside stages can change Deployed later (Drift and member-adopt for deleted interfaces, adopted ASG seeds and deletions); then the walk behaves as for a history without timeouts.
- The bound query parses the bound's file and detoasts the files of later stages; older files are never read. That needs a subquery with offset 0 and the range conditions first, with files ? path and the cast outside.
- An interface that also has a confirmed membership still ends with Drift in the same case; the root Overwrite resolves it.
- A moved root path starts with its own ahead state, which is too strict if the operator moved the Terraform state along; that ends as Drift the root Overwrite resolves.

In the code: apps/server/src/terraform-stages.ts (terraformAhead, aheadWrites, ipv6CopyRefusal, precheck, observeStage), apps/server/src/terraform-overwrite.ts (overwritePrecheck), apps/server/test/terraform-ahead.db.test.ts.
