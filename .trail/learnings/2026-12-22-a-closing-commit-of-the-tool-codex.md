---
title: "A closing Commit of the tool may skip the stop over Drift only for what it carries itself, and deleting a Retired NSG takes three changes together"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-r3-closing
id: l-ca3a4a1d
scope: repo
status: active
src: agent
touches:
  - packages/db/src/arm-deployments.ts
  - packages/db/src/deployment-plan.ts
  - packages/engine/src/write-plan.ts
  - apps/server/src/deployment-precheck.ts
---

## Decided
Stage 2 lets a closing Commit of the tool deploy past Drift and deny Policy findings, one NSG at a time. It trusts the close-only mark of the Version only if no other Commit since the last deployed Version changed a resource that this Deployment writes. Otherwise each write has to prove from the plan that it only closes traffic, and the rest is held. Despite its name the mark is not about Terraform.
The readback at the end of a Deployment accepts the deleted subnet of a Retired NSG, separately from the deletion of the NSG that ADR 0029 decides.

## Tried and ruled out
Trusting the mark alone: a Deployment plans from the Deployed state, so it also carries a person's Commit that stage 2 had stopped, and its openings reached Azure past both checks.
Counting every unmarked Commit since the last Deployment: a Commit for another Environment then kept an expired allow Rule open, because an NSG with a Managed ASG reference can never prove closure.
Deciding from Deployment rows: a Commit has no row in every Environment it matters to, and a re-home moves an undelivered opening into another Environment.
Deleting the Retired NSG as part of the readback fix: the translation keeps every Retired NSG, a publication trigger rejects a Version that drops one, and the Deployed row of the subnet has no release path without a Zone flag.

## Watch out
Compare changed facts and writes with INTERSECT; as a semi-join PostgreSQL chose a nested loop of 46 seconds. An incomplete inventory read, a subscription that left or a moved VNet must never count as a deleted subnet.

In the code: version_commit.terraform_close_only, closingWrites and carriesUnmarked in packages/db/src/deployment-plan.ts, closingNsgWrites in packages/engine/src/write-plan.ts, preserve_retired_nsgs() in migration 012b.
