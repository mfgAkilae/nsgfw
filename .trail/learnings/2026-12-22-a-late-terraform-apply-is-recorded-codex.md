---
title: "A late Terraform apply is recorded before the plan, and a bootstrap never writes an empty contract over a filled one"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-note-terraform
id: l-0478b5ec
scope: repo
status: active
src: agent
touches:
  - apps/server/src/terraform-stages.ts
  - apps/server/src/terraform-github.ts
  - packages/git/src/index.ts
---

## Decided
When Azure shows an NSG or association only after the apply timeout, the worker first records it as Deployed and then plans. It accepts only the exact target of the merged step.
A bootstrap that merged with extra commits counts as done when the contract is the one that nsgfw's own commit held. nsgfw restores a changed contract only when it provably holds nothing.

## Tried and ruled out
Accepting the late state only in the pre-check: the next contract is rendered from the Deployed state, leaves the new NSG out, and its apply destroys it.
Accepting it for any plan that exists already: a plan orders its writes from the Deployed state it read.
Comparing the merged contract with the empty bootstrap contract: a root that the operator had prepared looked changed, and the restore would have emptied it, with auto-merge even without a person.

## Watch out
nsgfw merges a GitHub pull request while an optional check is open or red. A check that has to hold a merge back must be a required check.

In the code: confirmLateStages in apps/server/src/terraform-stages.ts, missingBootstrapFiles in apps/server/src/terraform-github.ts, mergeWhenAllowed in packages/git/src/index.ts.
