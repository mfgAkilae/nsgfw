---
title: Alert deliveries take the shared Recovery write lock instead of locking the Recovery row
author: MfgAkilae
date: 2026-11-30
branch: fix/97-alert-review
id: l-e33cdfca
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/alert-delivery.ts
  - packages/db/src/instance-recovery.ts
  - packages/db/src/policy-preview.ts
  - packages/db/src/migrations/041-alert-notifications.ts
  - scripts/grant-serving-roles.sql
---

## Decided
Alert delivery calls Key Vault and the receiver for up to about 30 s. It takes pg_advisory_xact_lock_shared on the Recovery write key and reads the Recovery state without a row lock, like every other Recovery write. Recovery check, Recovery start, Handover and step-up commit their gate first and then drain running writes without a statement timeout. A later Policy denial updates the reason of an existing held expiry notice; the alert detail includes the reason, so the unique index does not swallow the new alert.

## Tried and ruled out
Reading instance_recovery FOR SHARE in the delivery: the row lock lasted through the network call and every Recovery state update failed with a 3 s statement timeout while a webhook or SMTP server hung, including Recovery start by an admin.

## Watch out
Lock order is Recovery key shared, the leased alert_delivery row (skip locked), then the alert channel key shared; the channel writer takes the channel key, the access key and the audit key but never the Recovery key. The Managed ASG execution fence try-locks the Recovery key and reports 55P03 while a delivery runs. The worker needs update(reason) on rule_expiry_notice.

In the code: packages/db/src/alert-delivery.ts, packages/db/src/instance-recovery.ts (drainRecoveryWrites), packages/db/src/policy-preview.ts, packages/db/src/migrations/041-alert-notifications.ts, scripts/grant-serving-roles.sql.
