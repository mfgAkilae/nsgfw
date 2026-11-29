---
title: Require a permission report before calling a flow window empty
author: MfgAkilae
date: 2026-11-28
branch: fix/91-flow-table-access
id: l-15f1cffc
scope: repo
status: active
src: agent
touches:
  - apps/server/src/flow-routes.ts
  - apps/server/test/zone-flows.db.test.ts
  - docs/design/architecture.md
  - packages/azure/src/traffic-analytics.ts
  - packages/azure/test/traffic-analytics.unit.test.ts
  - packages/azure/test/traffic-fixture.ts
---

## Decided
Use the Azure Logs permission report from the same query to confirm the target workspace and table before showing an empty Flow view, because that keeps the evidence bound to the original table query and needs no extra query slot.

## Tried and ruled out
Do not infer access from a successful response with complete columns and empty rows, because Azure can silently filter an unreadable table. ARM table metadata describes the table and does not establish data access.

## Watch out
Microsoft illustrates the report shape for resource-context queries. A workspace response that omits the matching permission entry leaves access unconfirmed.

In the code: packages/azure/src/traffic-analytics.ts requests Prefer: include-permissions=true and checks permissions.dataSources for NTANetAnalytics. See https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/azure-resource-queries#partial-access.
