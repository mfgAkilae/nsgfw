---
title: "Managed ASG writes stay out of Terraform Environments until member steps exist there, and a conflicting PR stack ships through its top layer"
author: MfgAkilae
date: 2026-11-30
branch: integration/terraform-on-121
id: l-f5825eed
scope: repo
status: active
src: agent
touches:
  - apps/server/src/terraform-stages.ts
  - packages/db/src/deployment-plan.ts
  - apps/server/src/environment-service.ts
---

## Decided
On 2026-11-30 the Terraform stack (GitHub mode, observation, Handover evidence) was merged onto the Managed ASG delivery. A Terraform Environment has no ASG Writer evidence, so a Managed ASG member there stops the Preview with managedAsgWriterRequired, and a write that depends on member steps is marked failed with "Managed ASG member steps required." and never enters a Terraform pull request. Real Managed ASG support in Terraform mode is follow-up #201.
The three stacked PRs conflicted in 13 files with the Managed ASG branch, whose migration 039c must run before 040. Main merged the top layer (#193, which contains #191 and #192) onto the Managed ASG head once, retargeted it to main and delivers the stack in one merge after #200, instead of updating every layer.

## Tried and ruled out
Updating #191, #192 and #193 one by one: each layer would need its own conflict resolution and CI run, and #191 alone conflicts with the Managed ASG branch.

## Watch out
A Terraform Deployment whose writes are held stays running instead of failed, and queue_managed_asg_jobs only queues ARM Environments; both are in #201. Close #192 by hand after the stack lands, because its base is not main.

In the code: apps/server/src/terraform-stages.ts (completion when no write is pending), packages/db/src/deployment-plan.ts (deploymentInputs, failHeldWrites), apps/server/src/environment-service.ts (role request).
