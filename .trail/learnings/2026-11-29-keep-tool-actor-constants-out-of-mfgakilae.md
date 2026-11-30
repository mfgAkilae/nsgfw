---
title: Keep tool actor constants out of the proposal producer import cycle
author: MfgAkilae
date: 2026-11-29
branch: t3/change-set-management
id: l-38a707bf
scope: repo
status: active
src: agent
touches:
  - apps/server/src/change-set-routes.ts
  - apps/server/src/rule-routes.ts
  - apps/server/test/approval.db.test.ts
  - apps/server/test/change-sets.db.test.ts
  - apps/server/test/scheduled-commits.db.test.ts
  - apps/web/src/ChangeSets.tsx
  - apps/web/src/Console.tsx
  - apps/web/src/Inbox.tsx
  - apps/web/src/messages.ts
  - e2e/inbox.spec.ts
---

## Decided
Keep the Inventory Adopt actor ID in the dependency-light inventory data module. Change set management, the proposal producer, and publication need the same ID.

## Tried and ruled out
Importing the ID from the proposal producer led Node to load publication before the producer initialized the ID when the new management list imported Expiry and Approval. Vitest loaded the API, but its Preview worker could not start. The native Playwright fixture exposed the underlying initialization error.

## Watch out
A successful typecheck and API injection startup do not exercise the native ESM initialization order for a Preview worker. Check the built server and worker when adding an import between management, proposal producers and publication.

In the code: packages/db/src/inventory-delta.ts exports inventoryActor. apps/server/src/preview-pool.ts launches the built Preview worker in Node.
