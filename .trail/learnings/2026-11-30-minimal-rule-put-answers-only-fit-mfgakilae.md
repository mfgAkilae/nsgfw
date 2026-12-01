---
title: Minimal Rule PUT answers only fit Editors in the instance Scope
author: MfgAkilae
date: 2026-11-30
branch: feat/212-preview-target
id: l-aec29e7e
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/config.ts
  - apps/server/src/index.ts
  - apps/server/src/rule-routes.ts
  - apps/server/src/session-routes.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/member-steps.db.test.ts
  - apps/server/test/rule-admission.unit.test.ts
  - apps/server/test/runtime.unit.test.ts
---

## Decided
A Rule PUT with Prefer: return=minimal returns only the written rows, the folders, the new token and the Change set, and only to an Editor with a Role in the instance Scope. A scoped Editor and any request without the header still get the full Rule workspace. The console merges the written rows into its workspace and reloads it when the answer does not fit.

## Tried and ruled out
Minimal answers for scoped Editors: a Draft edit can make other Rules readable or unreadable for them (anchors and overlap in readableRules, throughChangeSet), so merging single rows on the client would lose or keep the wrong Rules.

## Watch out
RuleEditor keeps its own workspace reference because consecutive writes can return before the parent renders again. The write admission (NSGFW_RULE_WRITE_LIMIT) must stay at most the pool size (NSGFW_DATABASE_POOL_SIZE) minus four; the server refuses to start otherwise.

In the code: packages/db/src/rule-edits.ts (writtenRules), apps/server/src/rule-routes.ts, apps/server/src/config.ts, apps/web/src/rule-api.ts (mergeWrittenRules).
