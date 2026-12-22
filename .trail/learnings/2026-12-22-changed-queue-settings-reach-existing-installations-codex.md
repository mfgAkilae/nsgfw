---
title: "Changed queue settings reach existing installations only through the migrate role, and a scale-set interface reuses the private endpoint mark"
author: Codex-akilae-at
date: 2026-12-22
branch: fix/bughunt-20261221-drift
id: l-0a30781d
scope: repo
status: active
src: agent
touches:
  - packages/db/src/job-queue.ts
  - packages/db/src/inventory-jobs.ts
  - packages/db/src/member-drift.ts
  - packages/azure/src/arm-deployment.ts
---

## Decided
Minute jobs carry a heartbeat, so the job of a lost worker runs again within minutes. The migrate role updates the settings of queues that exist, because creating a queue again changes nothing and the runtime role may not write those columns.
A scale-set interface in a Managed ASG shows as Drift and carries the private endpoint mark besides its own.

## Tried and ruled out
A short expiry or a key per minute instead of the heartbeat: both let a second run start beside a slow first one.
Only a new mark for scale-set interfaces: the lock on NSG Overwrites (migration 047) and older replicas know only the private endpoint mark for a member the tool never writes. Reusing it needed no migration and is safe in a rolling update.

## Watch out
A worker that is cut off from PostgreSQL for more than a minute can overlap with the retry. That the compute API returns the ASGs of a scale-set interface was modelled in tests and not checked against Azure.

In the code: migrateJobQueue and boss.updateQueue in packages/db/src/job-queue.ts, nsg_overwrite_lock in migration 047, packages/db/test/job-heartbeat.db.test.ts.
