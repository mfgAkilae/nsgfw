---
title: "Azure DevOps completes a clean pull request with its expected source commit and falls back to auto-complete, and only Azure DevOps Environments are fenced from…"
author: MfgAkilae
date: 2026-11-30
branch: feat/114-terraform-azure-devops
id: l-a1591f2c
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/src/environment-service.ts
  - apps/server/src/index.ts
  - apps/server/src/terraform-github.ts
  - apps/server/test/environments.db.test.ts
  - apps/server/test/inventory-adopt.db.test.ts
  - apps/server/test/managed-asg-upgrade.db.test.ts
  - apps/server/test/terraform-upgrade.db.test.ts
  - apps/web/src/AdminSettings.tsx
  - apps/web/src/Deployments.tsx
---

## Decided
- Azure DevOps runs behind the same RepositoryWriter seam as GitHub. A dispatcher routes each call by the repository's provider; settings recorded without a provider stay GitHub, and the bootstrap intent keeps the old owner/name/baseBranch shape for GitHub so existing bootstrap branch hashes do not change.
- Merging mirrors GitHub: with no enabled blocking branch policy and a clean merge, the tool completes the pull request itself and sends the expected source commit as lastMergeSourceCommit. Otherwise it sets auto-complete. Auto-complete in Azure DevOps has no expected-head guard, so a refused completion (409/412) falls back to auto-complete only after re-reading that the head is unchanged.
- A completed pull request counts as merged at lastMergeCommit. Azure observation of the merged contract bytes stays the proof that the step landed.
- Migration 045 fences only Azure DevOps Environments from the previous worker through a second session setting, so the predecessor release keeps deploying GitHub Environments during the rolling upgrade.

## Tried and ruled out
- Always setting auto-complete: simpler, but it loses the head guard that GitHub's merge and auto-merge both carry.
- Taking the auto-complete identity from the pull request's createdBy: a person may have opened the pull request for an nsgfw branch. The adapter asks connectionData for the authenticated identity instead.

## Watch out
- Neither connectionData nor cancelling auto-complete with the empty GUID is in the REST 7.1 reference; both follow the Azure DevOps CLI and SDK. The merge type policy ID fa4e907d-c16b-4a4c-9dfa-4916e5d171ab differs from the minimum reviewer policy only in a few characters.
- Azure DevOps answers an unauthenticated request with HTTP 203 and a sign-in page, which fetch counts as ok.

In the code: packages/git/src/azure-devops.ts (mergeWhenAllowed, publish), packages/git/src/index.ts (gitProviders), packages/model/src/environments.ts (terraformRepository), packages/db/src/migrations/045-terraform-azure-devops.ts, packages/db/src/deployment-lease.ts.
