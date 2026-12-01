---
title: A Terraform pre-check treats interfaces the Terraform state holds differently as written by the apply
author: MfgAkilae
date: 2026-12-01
branch: feat/201-terraform-managed-asg
id: l-fdf72f8b
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/terraform-member-steps.db.test.ts
---

## Decided
A Terraform pre-check (stage and Overwrite) treats every network interface whose association in the Terraform state, as reconstructed from merged steps that ended in applyTimeout, differs from the stage's Data contract file as written by the apply. The azurerm association then rewrites that interface and copies ASGs that sit only on IPv6 onto IPv4, so such an interface with a foreign IPv6-only ASG refuses the step. Without a confirmed membership the interface gets only this IPv6 check, not a Drift refusal. The ahead state is read only for the stage's root paths, starting at the observed step before the first timed-out one of that path.

## Tried and ruled out
Calling ipv6UnionRefusal with written=true and no baseline: createAsg writes have a null member baseline, so the function read the ASG as a network interface and threw "Missing network interface IP configurations"; ipv6CopyRefusal checks these interfaces instead. Refusing such an interface as Drift: no Drift poll, Version or Overwrite could ever clear it, so the root would stay blocked. Merging the ahead state of all paths: after a pathPattern move the old path's entry accepted a hand-made join.

## Watch out
An interface that also has a confirmed membership still ends with Drift in the same case; the root Overwrite resolves it. A moved root path starts with its own ahead state, which is too strict if the operator moved the Terraform state along; that ends as Drift the root Overwrite resolves.

In the code: apps/server/src/terraform-stages.ts (terraformAhead, aheadWrites, ipv6CopyRefusal, precheck), apps/server/src/terraform-overwrite.ts (overwritePrecheck).
