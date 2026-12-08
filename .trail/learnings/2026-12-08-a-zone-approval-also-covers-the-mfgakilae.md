---
title: "A Zone Approval also covers the members of each Managed ASG its NSG rules name, and Rule expiry already serializes with Commits"
author: MfgAkilae
date: 2026-12-08
branch: t3/managed-asg-approval-rebase
cost: { minutes: 64, tokens: 241393 }
id: l-791e4c23
scope: repo
status: active
src: agent
touches:
  - packages/db/src/approval-review.ts
  - apps/server/test/rule-expiry-concurrent-commit.db.test.ts
  - packages/db/src/rule-expiry.ts
  - packages/db/src/versions.ts
---

## Decided
- The per-Zone Approval content holds one entry `managedAsgMembers: { <managed asg id>: sha256(sorted NIC ids) }` for every Managed ASG that the Zone's NSG rules name. An NSG rule names only the ASG id, so another Commit could add NICs without changing the rule text, and a clean Rebase kept the Approval (ADR 0007's "another Commit then widens G" case).
- Members come from the candidate rule base (head + draft) at Approve, Rebase and Commit alike. A digest, not the NIC list: the content is stored per Approval row and only compared, and large ASGs hold thousands of NICs.
- Narrowing (a member removed, also by automatic Adopt) resets the Approval too. Fail closed, like any other content change of the Zone.

## Tried and ruled out
- Rule expiry racing a human Commit into a duplicate Version number: not possible. processRule takes instance_commit_policy FOR UPDATE before it reads the head, every Commit takes the same row lock before it publishes, and the change_set insert trigger check_new_draft_head takes it FOR SHARE.

## Watch out
- A test publisher that inserts change_set and calls publishVersion without approvalLevel(trx, true) does not model a Commit: against a running expiry it deadlocks or blocks on that row lock.
- Approvals given before this change on Zones whose rules name a Managed ASG must be given again once.

In the code: packages/db/src/approval-review.ts approvalRequirements; apps/server/test/rebase-managed-asg-approval.db.test.ts; packages/db/src/rule-expiry.ts:240; packages/db/src/versions.ts:773.
