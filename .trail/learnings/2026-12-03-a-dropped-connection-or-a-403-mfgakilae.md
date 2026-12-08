---
title: A dropped connection or a 403 during an ARM Deployment retries instead of failing it
author: MfgAkilae
date: 2026-12-03
branch: fix/bughunt-2026-12-03
cost: { minutes: 32, tokens: 195507 }
id: l-df01d4a6
scope: repo
status: active
src: agent
touches:
  - packages/azure/src/environment-access.ts
  - packages/db/src/audit-log.ts
  - apps/server/src/terraform-stages.ts
  - packages/engine/src/import/changed-flows.ts
  - packages/azure/src/arm-deployment.ts
  - apps/server/src/arm-deployment.ts
  - apps/server/test/versions.db.test.ts
  - GLOSSARY.md
---

## Decided
An ARM GET that fails in transport (socket reset, 15 s timeout, budget store error) throws ArmFailure with retryMs, like a 5xx answer, so Stage 2, the Overwrite pre-check and the final readback retry it. checkScope with propagateDeferral turns any failed permission read into AzureReadDeferred, because a failed read proves no missing right. A write refused with 403 AuthorizationFailed runs the permission check again (architecture.md, Retry unit): rights present means a rejected retry, a right still missing makes the error permanent.

## Watch out
Retries of a rejected write stay bounded by the 30-minute retry window (retry_started_at); the 403 retry is marked resolved, so expiry fails the write instead of fencing it as uncertain. RequestDisallowedByPolicy and LinkedAuthorizationFailed stay permanent at once. Stage 2 retries themselves still have no 30-minute bound.

In the code: packages/azure/src/arm-deployment.ts (sendWithBudget catch, ArmFailure.authorizationFailed), packages/azure/src/environment-access.ts (checkScope), apps/server/src/arm-deployment.ts (deliver recheck). Tests at the end of apps/server/test/versions.db.test.ts.
