---
title: Terraform member steps keep v1 of the Data contract and refuse the azurerm IPv6 ASG union only where the apply writes the interface
author: MfgAkilae
date: 2026-12-01
branch: feat/201-terraform-managed-asg
id: l-fc89d608
scope: repo
status: active
replaces: l-6e727c3e
src: agent
touches:
  - README.md
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/asg-auto-adopt.db.test.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - docs/adr/0006-asg-objects-one-managed-asg-per-vnet.md
  - packages/db/src/terraform-drift.ts
  - packages/engine/src/draft-preview.ts
  - packages/engine/test/preview-member-writes.unit.test.ts
  - packages/azure/src/arm-deployment.ts
---

## Decided
Terraform member steps keep version 1 of the Data contract: it already carries asgs and asgMemberships (default empty), so #201 fills them without a version bump and existing roots stay byte-identical. In the Preview, a bootstrapped root of the subscription (plus a recent inventory check and an Environment member) is the ASG writer evidence; the Preview marks Terraform member writes "Pipeline permissions not verified", because the tool cannot read the pipeline's RBAC. deleteAsg rides in the Environment's last step unless it waits for a deleteNsg. The azurerm association (v4 and v5) writes a network interface only when the apply creates or deletes one of its associations, and then copies the ASGs of every IP configuration, IPv6 included, onto the IPv4 ones. So the pre-check refuses a step with a membership write on an interface that holds an ASG on IPv6 alone, and the Overwrite pre-check refuses while such an interface's managed membership differs from the confirmed one; untouched interfaces do not block the root. Adoption in place stays in ARM mode (422 asgAdoptTerraform); the Preview checks only the after state, so a Draft that drops an adoption passes. Root findings and the root Overwrite cover Managed ASG Drift and Drift of interfaces with confirmed associations. A member write whose target Azure already shows passes the pre-check only when a merged step that ended in applyTimeout wrote exactly that key and no observed step of the root changed it since (read from terraform_stage files); for an ASG only the nsgfw-managed-by marker counts.

## Tried and ruled out
A Data contract version 2: bootstrapped HCL rejects unknown versions. A pull request of its own for an ASG deletion. Refusing the IPv6 union for every member interface of the root: an NSG-only step writes no interface. Accepting any live state equal to a member write's target: a join made by hand before its pull request would pass outside the Terraform state, and a later leave would destroy nothing. A late observation that checkpoints applyTimeout stages: it changes the input of the stageFiles replay and needs an idle root.

## Watch out
The way out after an apply timeout covers only the step that writes the member; an earlier step of the next Deployment stops at Drift on confirmed members, and the root Overwrite resolves it. A Managed ASG someone attached by hand cannot be removed by Terraform (#223). Drift on an interface outside every Managed ASG stays with the resource, without an Overwrite. A deleted member network interface holds the whole root until the inventory proves the deletion and a Version stops pinning it. The second pre-check before the merge runs only with autoMerge; manual merges and applies nsgfw does not start go unchecked. Writes within 30 s of the previous Deployment get one pull request each. Test estates need nsgfw-managed-by on the NSG baselines; a second Drift poll in a test needs drift_check reset.

In the code: apps/server/src/terraform-stages.ts (ipv6UnionRefusal, terraformAhead, aheadAsTarget, stageBaselines, observeStage), apps/server/src/terraform-overwrite.ts, packages/db/src/terraform-drift.ts (terraformRootFindings), packages/engine/src/draft-preview.ts, packages/azure/src/arm-deployment.ts (ipv6OnlyAsgs), packages/db/src/migrations/052-terraform-managed-asg.ts.
