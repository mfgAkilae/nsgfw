---
title: "The audit writer hashes the stored form of each field, not the request value"
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 32, tokens: 195507 }
id: l-f1361547
scope: repo
status: active
src: agent
touches:
  - packages/azure/src/environment-access.ts
  - packages/db/src/audit-log.ts
  - apps/server/src/terraform-stages.ts
  - packages/engine/src/import/changed-flows.ts
  - packages/azure/src/arm-deployment.ts
  - GLOSSARY.md
---

## Decided
The audit append canonicalizes every event before hashing: the Change set ID is lower-cased (the uuid column returns lower case) and every text field replaces lone UTF-16 surrogates with U+FFFD (node-pg sends U+FFFD for them). The verifier and the SIEM collector hash the row PostgreSQL returns, so the writer must hash exactly that form.

## Tried and ruled out
Lower-casing IDs only at the routes: many record() calls take setId from the request, and free text (decision comments, reasons) reaches audit fields from many places. Fixing it once in append covers all of them.

## Watch out
Before the fix one upper-case Change set ID in a URL or one lone surrogate in a review comment marked the chain broken for good (verification stops at the first broken entry and the log is append-only). Entries written before the fix keep their hashes; only new entries are canonicalized. A NUL character still makes the INSERT fail (PostgreSQL text refuses it), so the request fails with 500 and nothing is written.

In the code: packages/db/src/audit-log.ts (stored(), append), tests packages/db/test/audit-hash-roundtrip.db.test.ts and the two "stores a verifiable entry" tests in audit-log.db.test.ts.
