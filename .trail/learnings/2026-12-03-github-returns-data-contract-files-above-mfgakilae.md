---
title: GitHub returns Data contract files above 1 MB only through the blobs API
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 60, tokens: 346071 }
id: l-4bcdd3ba
scope: repo
status: active
src: agent
touches:
  - BUGHUNT.md
  - apps/server/src/index.ts
  - apps/server/test/startup-signals.unit.test.ts
  - apps/server/test/asg-auto-adopt.db.test.ts
  - packages/db/src/alert-delivery.ts
  - apps/server/test/terraform-github.unit.test.ts
  - packages/git/src/index.ts
  - apps/server/test/expiry-proposal-principal.db.test.ts
  - packages/db/src/rule-expiry.ts
  - apps/server/test/database-connection-loss.db.test.ts
---

## Decided
readFile follows the contents API's sha to git/blobs when the contents API answers with encoding "none" (files of 1-100 MB) and keeps the size and base64 checks. A Data contract takes about 730 bytes per NSG rule, so roughly 1,400 rules in one root pass 1 MB.

## Watch out
GitHub documents a 403 too_large for some large-file requests on the JSON media type; only the encoding "none" variant is handled and tested, the other needs a check against real GitHub. Azure DevOps streams raw bytes and is not affected.

In the code: packages/git/src/index.ts readFile, apps/server/test/terraform-github.unit.test.ts.
