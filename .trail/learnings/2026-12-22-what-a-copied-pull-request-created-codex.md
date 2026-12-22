---
title: "What a copied pull request created is taken over, what it changed stays Drift, and rows of a subscription that left are kept"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-r3-recovery
id: l-51dacf5f
scope: repo
status: active
src: agent
touches:
  - packages/db/src/migrations/059-left-members.ts
  - packages/db/src/migrations/060-handover-markers.ts
  - packages/db/src/instance-recovery.ts
  - apps/server/src/terraform-stages.ts
---

## Decided
A copied database carries the open pull requests of the previous Instance. After the Handover the tool never merges them. What such a pull request created is taken over once Azure shows exactly the merged contract; what it changed on known resources stays Drift until a person confirms or overwrites it.
Managed ASG rows of a subscription that left move to the Environment that holds it now. Without one they stay and are left out of checks and plans. Only a person who forgets the Zones deletes them.
A confirmed Handover transfers the marker of NSGs and Managed ASGs into the checkpoint, so a marker difference after a Handover is real Drift. The one exception is a Terraform Environment until an apply showed the new marker.

## Tried and ruled out
Accepting every late apply of a copied step: it hid a change that a person has to review and put the old Instance ID back.
Leaving all of it as Drift: an ASG or NSG without a checkpoint shows no Drift, so every later Deployment stopped without a way out.
Deleting the rows of a subscription that left automatically: when it came back, the planner wanted to create ASGs that Azure still had.

## Watch out
The learning "Membership drift is drift of the" network interface from 30 November says a marker difference after a Handover is normal for ASGs, as for NSGs. That was this defect. Branch names of step pull requests repeat between the original and the copy up to the copied Version.

In the code: record_handover_marker(), transfer_handover_marker(), release_unflagged_members(), takeOverCopiedStages in apps/server/src/terraform-stages.ts, recovery_handover_resource.verified_at.
