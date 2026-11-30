---
title: "One API replica cannot hold a 2 s Preview p95 for 20 Editors; write admission, debounce and slot queue set the floor"
author: Stephan
date: 2026-11-30
id: l-e77309e0
scope: repo
status: active
touches:
  - README.md
  - apps/server/src/preview-pool.ts
  - apps/server/test/preview-pool.unit.test.ts
  - docs/performance/worker-sizing.md
  - infra/compose/README.md
  - infra/compose/compose.yaml
  - infra/installation/README.md
  - infra/installation/tests/installation.tftest.hcl
  - infra/installation/workload.tf
---

## Decided
Size Preview slots per process from os.availableParallelism(), capped at four (defaultPreviewWorkers in apps/server/src/preview-pool.ts). Node 24 already floors the cgroup v2 CPU quota there, so a 4 vCPU container gets four slots without an own cgroup parser. Each loaded slot holds about 345 MiB; the cap keeps an unlimited host from holding that per core. The Azure installation runs two 4 vCPU / 8 GiB `all` replicas with NSGFW_PREVIEW_WORKERS=4 (infra/installation/workload.tf); Compose limits `api` to 4 vCPU / 8 GiB. Evidence: docs/performance/preview-slots-29cb5350.

## Tried and ruled out
More slots per process: on the 10-performance-core Mac, twelve slots doubled the service p95, and under a 4 vCPU limit four slots beat three (3.82 s against 4.28 s). No configuration got below 2.45 s for 200 NSGs. The p95 Editor waits for one of four Rule write admissions per replica (ruleWriteLimit in rule-routes.ts), then the 500 ms debounce from migration 008, then a free slot. Without any slot queue the floor is about 1.6 s with two replicas.

## Watch out
The pinned bench client runs all 20 Editors in one Node thread and parses each ~12 MB Rule PUT response in turn. That hides the admission steps and inflates late PUTs by up to 0.3 s. Use the parallel client (repro/editor.mjs) for PUT breakdowns. Record the host load average per container arm: outside load once doubled the CPU time of a capped wave. Splitting api and worker in Azure still needs a second database identity, because requireAuditRuntime rejects an API role that can update the audit_verification worker columns.
