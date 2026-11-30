---
title: A finished Preview revision does not identify the worker that published it
author: MfgAkilae
date: 2026-11-30
branch: scratch/128-preview-finish-ack
id: l-6c35e314
scope: repo
status: active
src: agent
touches:
  - apps/server/src/preview-publication.ts
  - apps/server/test/preview-ack.db.test.ts
---

## Decided
Treat publication state as local to the exact claimed job. Preserve its worker through a missed parent heartbeat only while its fenced write is returning or has succeeded. Keep the slot occupied until the matching Ack, and bound the wait.

## Tried and ruled out
A PostgreSQL receipt keyed by Change Set and Revision cannot tell which claim published it. The expiry test let a different claimant publish that very same revision. The first claimant still had to lose its worker. With a real committed insert and its Ack withheld, the old pool terminated the worker that had actually published.

## Watch out
The database transaction may have committed before its promise resolves in the worker. Mark entry before submitting the write, clear on false or error, and keep Ack validation by worker identity and claim. A new job gets its own cell.

In the code: apps/server/src/preview-publication.ts and preview-pool.ts, apps/server/test/preview-ack.db.test.ts. The grace after a missed renewal is 1000 ms and is checked at pool ticks.
