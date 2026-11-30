---
title: "Branches land on main in migration-name order, and a branch that lands later renames its migration"
author: MfgAkilae
date: 2026-11-30
branch: delivery/92-76-96-observability
cost: { minutes: 14, tokens: 302212 }
id: l-a2a0cf03
scope: repo
status: active
src: agent
touches:
  - packages/db/src/index.ts
---

## Decided
Parallel feature branches each add a migration (for example 039b1, 039c, 040). Kysely's Migrator runs them in name order and, without allowUnorderedMigrations, rejects an installation whose new migration sorts before one it already ran. Main therefore merges branches in migration-name order. When a branch is delayed (here #97 with review findings) while later-numbered branches are ready, the delayed branch renames its migration to sort after everything on main at its delivery time (039b1 became 041) instead of holding the ready branches back.

## Ruled out
Keeping the original sub-letter name (039b1) and merging it after 039c/040: an upgraded installation that already applied 039c would fail with a corrupted-migrations error.

## Watch out
Renaming touches the migration registry in packages/db/src/index.ts, upgrade fixtures, grant scripts and docs that name the file. Reserve numbers per open branch (041 #97, 042 #122, 043 #116 on 2026-11-30) and fix the final number at integration.

In the code: packages/db/src/index.ts (migrate, hasRequiredSchema), packages/db/src/migrations/.
