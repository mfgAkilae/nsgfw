---
title: Keep an explicitly unset Instance setting as JSON null in Version history
author: MfgAkilae
date: 2026-11-28
branch: feat/64-commit-versions
id: l-cfe7bbcd
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/index.ts
  - apps/server/src/rule-routes.ts
  - apps/server/src/session-routes.ts
  - apps/server/test/preview.db.test.ts
  - apps/web/src/Console.tsx
  - apps/web/src/DraftBar.tsx
  - apps/web/src/messages.ts
  - e2e/identity-server.ts
  - packages/db/src/draft-previews.ts
---

## Decided
Use JSON null for an explicitly unset historical setting because its presence distinguishes it from a setting that had no row at that Version.
## Tried and ruled out
Passing keyed values through jsonb_to_recordset fails with a not-null violation because PostgreSQL converts a JSON null into SQL NULL. A first Commit with an unset alert channel rolled back entirely.
## Watch out
Extract each value with the JSONB arrow operator before writing or comparing intervals. Keep the not-null constraint so that PostgreSQL rejects a missing value.
In the code: packages/db/src/versions.ts, replaceValues; apps/server/test/versions.db.test.ts publishes two Versions with unset optional settings.
