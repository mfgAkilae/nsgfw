---
title: "Alert delivery locks only the alert channel, never the settings row, while it calls the receiver"
author: MfgAkilae
date: 2026-11-30
branch: fix/97-alert-review
id: l-2bc7b58d
scope: repo
status: active
src: agent
touches:
  - packages/contract/test/__snapshots__/contract.unit.test.ts.snap
  - packages/db/src/alert-delivery.ts
  - packages/db/src/admin-settings.ts
  - apps/server/src/admin-routes.ts
  - docs/runbooks/alert-channel.md
---

## Decided
A delivery holds a shared advisory lock for the alert channel during the Key Vault lookup and the send, then reads the committed channel. A settings PATCH that changes the channel takes the exclusive lock before the access lock, waits at most 2 s, and otherwise answers 409 alertDeliveryRunning so the admin retries.

## Tried and ruled out
FOR SHARE on the tenant's instance_settings row until the transport ACK. A send may take up to 20 s (10 s Key Vault plus 10 s POST), but runtime statements time out after 3 s. Every settings PATCH and an instance admin's sign-in (an upsert on that row) failed with a statement timeout behind a slow receiver, including the PATCH meant to switch the broken channel off.

## Watch out
The delivery itself waits on the shared lock under the 3 s statement timeout; when a PATCH holds the exclusive lock longer, the job aborts and the outbox row stays pending for the next tick.

In the code: packages/db/src/alert-delivery.ts (deliverDueAlerts), packages/db/src/admin-settings.ts (lockAlertChannel, advisory key 1314080582/97), apps/server/src/admin-routes.ts (409), docs/runbooks/alert-channel.md.
