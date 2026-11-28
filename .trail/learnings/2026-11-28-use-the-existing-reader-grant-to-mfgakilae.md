---
title: Use the existing Reader grant to traverse management groups
author: MfgAkilae
date: 2026-11-28
branch: t3/instance-admin-onboarding
id: l-7b7beb6a
scope: repo
status: active
src: agent
touches:
  - README.md
  - apps/server/package.json
  - apps/server/src/entra-config.ts
  - apps/server/src/identity.ts
  - apps/server/src/index.ts
  - apps/server/src/session-routes.ts
  - apps/server/tsconfig.json
  - apps/web/package.json
  - apps/web/src/Console.tsx
  - apps/web/src/messages.ts
---

## Decided
Read each management group's direct children with Get and walk nested groups. The Environment Reader already needs managementGroups/read. Verify the Reader at the root, use the subscription tenant from ARM, and retain the previous reservations when inventory cannot be established.

## Tried and ruled out
Get Descendants can page a large hierarchy, but Microsoft lists a separate managementGroups/descendants/read action for it. ADR 0014's Reader deliberately omits that action. Resource Graph discovery can omit inaccessible subscriptions without an error and cannot establish a disjoint partition by itself.

## Watch out
Microsoft's generated Permissions reference describes the resource and resource-group overloads. Azure publishes a scope-relative subscription example. The equivalent management-group permission request still needs the dedicated live integration gate. Treat unknown results as unverified actions and never infer a grant from subscription permissions at a parent group.

In the code: packages/azure/src/environment-access.ts, apps/server/src/environment-service.ts, docs/design/architecture.md under Azure roles. Microsoft documents the distinct management group read actions at https://learn.microsoft.com/en-us/azure/role-based-access-control/permissions/management-and-governance#microsoftmanagement .
