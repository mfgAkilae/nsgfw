---
title: Check split-role grants by replaying captured statements as EXPLAIN under each serving role
author: MfgAkilae
date: 2026-12-08
branch: t3/audit-split-role-grants
cost: { minutes: 55, tokens: 344758 }
id: l-0ac3f2e6
scope: repo
status: active
src: agent
touches:
  - infra/compose/init-db.sh
  - infra/compose/grants.sh
  - scripts/verify-split-roles.sql
  - scripts/split-role-grants.ts
---

## Decided
To audit the grants of the split API and worker logins without writing fixtures for every path, capture the statements a targeted db test run executes and replay each one as EXPLAIN under `set local role` in a database that got the real grants.sh sequence. EXPLAIN runs ExecutorStart, which checks table, column, FOR UPDATE and function EXECUTE privileges, so no data is needed. The 2026-12-08 run (bughunt r05) found no gap beyond the known H25.

## Tried and ruled out
log_statement=all: it logs only top-level statements, so trigger bodies are missing. pg_stat_statements with track=all records nested statements too; its normalization turns typed literals into `interval $6`, so rewrite those to `$6::interval` and replace NEW./OLD. columns before replaying.

## Watch out
EXPLAIN does not check sequence USAGE (nextval runs at execution) or the bodies of SECURITY INVOKER functions and triggers; check those against the grants separately. track=all slows db tests enough that some time out; those failures are not findings. Create roles before migrate and run grants.sh as the non-superuser owner, like infra/compose/init-db.sh. Remove the round container with `docker rm -fv`, or the postgres image leaves its anonymous data volume behind.

In the code: infra/compose/grants.sh, scripts/grant-*.sql, scripts/verify-split-roles.sql, scripts/split-role-grants.ts.
