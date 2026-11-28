---
title: Keep audit verification available when the damaged chain cannot accept another entry
author: MfgAkilae
date: 2026-11-28
branch: t3/audit-export-verification
id: l-c3bc4b68
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/index.ts
  - apps/server/src/session-routes.ts
  - apps/web/src/AuditLog.tsx
  - apps/web/src/Console.tsx
  - apps/web/src/audit-messages.ts
  - apps/web/src/audit.css
  - e2e/audit-log.spec.ts
  - packages/db/src/audit-log.ts
  - packages/db/src/index.ts
---

## Decided
Keep an administrator's audit verification request in durable operational state outside the chain being inspected. The worker captures a committed high-water ID and verifies it from genesis. A request arriving during the scan must remain pending for another pass.

## Tried and ruled out
Requiring a successful audit append to start verification creates a circular dependency. If a corrupt tail already has a successor, the append-only chain's unique predecessor constraint can reject another append. An operator must still be able to request diagnosis then.

## Watch out
The restored local chain has one predecessor per entry. The alternate tail after a database recovery is evidence kept by the external collector. A recovery label does not excuse a broken local link.

In the code: packages/db/src/audit-verification.ts, packages/db/src/migrations/011-audit-log.ts, ADR 0019.
