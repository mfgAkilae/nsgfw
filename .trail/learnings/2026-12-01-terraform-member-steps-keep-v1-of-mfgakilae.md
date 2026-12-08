---
title: Terraform member steps keep v1 of the Data contract and refuse the azurerm IPv6 ASG union
author: MfgAkilae
date: 2026-12-01
branch: feat/201-terraform-managed-asg
id: l-6e727c3e
scope: repo
status: active
replaces: l-a35bdf22
src: agent
touches:
  - README.md
  - apps/server/src/terraform-overwrite.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/asg-auto-adopt.db.test.ts
  - apps/server/test/terraform-member-steps.db.test.ts
  - apps/web/src/DraftBar.tsx
  - apps/web/src/ObjectEditor.tsx
  - apps/web/src/messages.ts
  - docs/adr/0006-asg-objects-one-managed-asg-per-vnet.md
  - packages/azure/src/arm-deployment.ts
---

## Decided
Terraform member steps keep version 1 of the Data contract: it already carries asgs and asgMemberships (default empty), so #201 fills them without a version bump and existing roots stay byte-identical. In the Preview, a bootstrapped root of the subscription (plus a recent inventory check and an Environment member) is the ASG writer evidence; the Preview marks Terraform member writes "Pipeline permissions not verified", because the tool cannot read the pipeline's RBAC. deleteAsg rides in the Environment's last step unless it waits for a deleteNsg. The azurerm association (v4 and v5) collects the ASGs of every IP configuration, IPv6 included, and writes them on the IPv4 ones, so the pre-check and the Overwrite pre-check refuse a root's pull request while any member network interface holds an ASG on an IPv6 IP configuration that its IPv4 ones lack. Adoption in place stays in ARM mode (422 asgAdoptTerraform). Root findings and the root Overwrite cover Managed ASG and membership Drift; a member write whose target Azure already shows passes the pre-check (for an ASG only the nsgfw-managed-by marker counts), which is the way out after an apply timeout.

## Tried and ruled out
A Data contract version 2: bootstrapped HCL rejects unknown versions. A pull request of its own for an ASG deletion. Checking only the network interfaces a step writes for the IPv6 union: every apply recreates lost associations across the whole root.

## Watch out
A Managed ASG someone attached by hand cannot be removed by Terraform; the root Overwrite ends in an apply timeout (#223). A deleted member network interface holds the whole root until the inventory proves the deletion and a Version stops pinning it. Writes within 30 s of the previous Deployment get one pull request each. Test estates need nsgfw-managed-by on the NSG baselines, or a late apply shows tag Drift. Pre-checks read every member interface and Managed ASG of the root, so large roots cost many ARM reads.

In the code: packages/db/src/deployment-plan.ts, apps/server/src/terraform-stages.ts (stageFiles, stageBaselines, observeStage, ipv6UnionRefusal), apps/server/src/terraform-overwrite.ts, packages/db/src/terraform-drift.ts (terraformRootFindings), packages/azure/src/arm-deployment.ts (ipv6OnlyAsgs), packages/db/src/migrations/052-terraform-managed-asg.ts.
