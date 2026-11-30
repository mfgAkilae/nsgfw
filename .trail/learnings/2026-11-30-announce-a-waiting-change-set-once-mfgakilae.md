---
title: Announce a waiting Change set once per Submission and hold channel changes behind an in-flight delivery
author: MfgAkilae
date: 2026-11-30
branch: fix/97-alert-review
id: l-7b163c8a
scope: repo
status: active
src: agent
touches:
  - packages/db/src/alert-delivery.ts
  - packages/db/src/rule-expiry.ts
  - apps/server/test/alerts.db.test.ts
  - apps/server/test/inventory-adopt.db.test.ts
---

## Decided
A waiting-Change-set alert belongs to one Submission, identified by its submitted_at. A rebase and the Policy refresh triggers change the revision and policy_pending but keep submitted_at; only a person's submit or the tool's Policy clearance sets it again. Delivery checks that the same Submission still waits, not the same revision. A proven closing Adopt whose Preview holds no tool path is never announced, because the tool commits it without a person.
Expiry notices in the Inbox resolve their audience from the current Rule owner, Coverage and Scopes. The rule_expiry_notice rows stay receipts for the historical REST endpoint.
The delivery worker locks the tenant's instance_settings row FOR SHARE from the channel check until the transport ACK, so a channel PATCH either waits for the attempt or the worker rechecks the committed channel and cancels.

## Tried and ruled out
Deduplicating waiting alerts by Change set and revision: an Adopt rebase raises the revision, the adopt Policy trigger sets it pending and the worker clears it, so revision-based triggers fired twice for the same revision. A plain revision key also drops the alert of a Submission rebased before delivery.
Comparing the channel in the claim SELECT without a lock: a PATCH could commit during the Key Vault lookup and the worker still called the old destination.

## Watch out
Row-level AFTER triggers fire at the end of the nested statement, before later triggers in the same change_set UPDATE set policy_pending. Do not rely on the row state at trigger time to suppress a transient waiting state.
To test the PATCH-first order, hold pg_advisory_xact_lock(1314080582, 65) (the audit append lock): the PATCH has updated the settings row and waits before commit.

In the code: capture_alert and alert_waiting_once in packages/db/src/migrations/041-alert-notifications.ts, deliverDueAlerts in packages/db/src/alert-delivery.ts, currentExpiryNoticesFor in packages/db/src/rule-expiry.ts.
