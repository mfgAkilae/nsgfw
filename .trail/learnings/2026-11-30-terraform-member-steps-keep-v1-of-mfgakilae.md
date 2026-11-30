---
title: Terraform member steps keep v1 of the Data contract and treat a bootstrapped root as ASG writer evidence
author: MfgAkilae
date: 2026-11-30
branch: feat/201-terraform-managed-asg
id: l-a35bdf22
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/terraform-github.ts
  - apps/server/src/terraform-stages.ts
  - apps/server/test/environments.db.test.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - packages/db/src/deployment-lease.ts
  - packages/db/src/deployment-managed-asg.ts
---

## Decided
Terraform member steps keep version 1 of the Data contract: it already carries asgs and asgMemberships (default empty), so #201 fills them without a version bump and existing roots stay byte-identical. In the Preview, a bootstrapped root of the subscription (plus a recent inventory check and an Environment member) is the ASG writer evidence, because the pipeline writes, not the tool. deleteAsg rides in the Environment's last step unless it waits for a deleteNsg.

## Tried and ruled out
A Data contract version 2: bootstrapped HCL rejects unknown versions. A pull request of its own for an ASG deletion: one more apply for nothing.

## Watch out
The azurerm association (v4 and v5) collects the ASGs of all IP configurations of a NIC, IPv6 included, before it writes the IPv4 ones, so an ASG that sits only on the IPv6 configuration is copied to IPv4. Writes within 30 s of the previous Deployment inherit a cross-version Settle barrier and get one pull request each. Adoption in place stays ARM-only.

In the code: packages/db/src/deployment-plan.ts (terraform_step for member writes), apps/server/src/terraform-stages.ts (stageFiles, stageBaselines, observeStage), packages/db/src/migrations/052-terraform-managed-asg.ts.
