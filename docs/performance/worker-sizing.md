# Separate worker sizing for #128

The workload uses Schema 034 (`7415a181`) with the Fact Reader from `ac2ce0c2` applied as `685b7c4a`. It reuses the estate and session helpers from `perf/128-dedicated-runner` at `6c92c41e` and the repository's ARM Deployment fixture. The Windows Preview evidence at `d62d5302` measures the API and its internal Preview threads. The Windows workstream owns diagnosis of the Full Estate HTTP 500s.

| Profile | Zones | Rules | Objects | Changed NSGs | Publishers |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pilot | 204 | 102 | 102 | 4 | 1 |
| Full | 20,000 | 10,000 | 10,000 | 201 | 1 |

The client uses an authenticated synthetic administrator Session, edits through the API and publishes V2 through `POST /api/versions`. The normal Commit thread and Stage 1 gate use the production permission scope, Drift comparison, quota check and Policy check against local controlled ARM responses. The worker starts only after Publication queues the Deployment. It uses the production worker entry point, a restricted PostgreSQL role, pg-boss, the Deployment planner, Stage 2, ARM dispatch permits and final readbacks. Commit calculation is charged to the API cgroup and Deployment execution to the worker cgroup. The bootstrap supplies only the Recovery observation, synthetic token credential and HTTP transport for the local provider. Drift and inventory schedules are seeded outside the measurement window to focus on Deployment. The synthetic topology puts the Zones in one Environment and uses synchronous NSG PUT responses. The provider returns local responses with a synthetic quota for this topology. The result covers one Deployment with synchronous successful writes.

The pass gate requires HTTP 201, a queued V2 Deployment, observed Stage 1 quota and Policy requests, the expected engine version and V2 Rule and NSG facts, a prechecked Deployment in terminal state `deployed`, and exactly the expected confirmed writes. For each write the gate compares the plan, PostgreSQL checkpoint and provider state and checks subsequent ARM GETs. Any failed assertion, deadline, OOM event, missing resource counter or cleanup failure invalidates the result.

## Reproduce

Build the normal application image from a clean checkout of product revision `685b7c4a`. The benchmark runs offline once the application and `postgres:17-alpine` images are present locally. Run the harness from its own checkout. Use an unused output directory on a drive with sufficient free space.

```powershell
git worktree add --detach E:/nsgfw128-product 685b7c4a
docker build --tag nsgfw:128-worker-sizing E:/nsgfw128-product
python apps/server/bench/worker/run.py pilot nsgfw:128-worker-sizing --output E:/nsgfw128-worker-pilot
python apps/server/bench/worker/run.py full nsgfw:128-worker-sizing --output E:/nsgfw128-worker-full
```

Use local Docker Desktop with Linux containers, cgroup v2 and at least 8 VM CPUs for Full. The Full container caps require 14.75 GiB total plus 8 GiB host and VM reserve. Use Python 3.10 or newer. Build and tests should run in a dedicated window, without competing package acceptance work. On the NAS, the Pilot uses the shared `/tmp/nsgfw-heavy-test.lock` and a private output directory under `/var/tmp`. Package acceptance for #124 has priority. If Docker requires the NAS sudo wrapper, add `--sudo-docker`. The runner uses a private internal network, disposable PostgreSQL, bounded logs and read-only container roots. It removes only its own containers and network.

The runner saves the image IDs, caps, headroom, process exit state and cgroup counters. `before-worker.json` is the phase boundary after API Publication. `resources.json` records lifetime memory peaks, cumulative CPU usage, throttling and OOM counters for the live containers. `seed-cgroup.json` records the seed separately. A `passed` marker requires both Publication and terminal verification. Treat any output without it as diagnostic evidence.

## NAS pilot result

The Pilot passed on 2026-11-29. The API published V2 in 1.362 s and made one quota and four Policy requests during Stage 1. The worker reached and verified terminal status in 58.993 s from launch, including queue startup. V2 used engine 1.2.1. All four expected NSG writes were confirmed, each received at least two post-write GETs, and the provider observed 408 distinct final resource readbacks. Both precheck stages ran and the fixture received zero unsupported requests.

| Cgroup | CPU cap | Memory cap (MiB) | Lifetime peak (MiB) | CPU seconds | Throttled periods | Throttled seconds | OOM events / kills |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PostgreSQL | 1 | 768 | 185.3 | 6.027 | 19 | 0.074 | 0 / 0 |
| Seed | 1 | 640 | 80.3 | 1.273 | 9 | 0.233 | 0 / 0 |
| API | 1.5 | 1,280 | 294.9 | 2.931 | 0 | 0.000 | 0 / 0 |
| ARM fixture | 0.75 | 384 | 81.0 | 1.282 | 13 | 1.144 | 0 / 0 |
| Worker | 1.5 | 1,280 | 140.7 | 2.126 | 1 | 0.022 | 0 / 0 |
| Client | 0.75 | 384 | 71.1 | 1.351 | 14 | 0.610 | 0 / 0 |

The worker used about 0.036 CPU cores on average over its launch-through-verification window. PostgreSQL used 4.187 CPU seconds during the worker window. The API remained up and used 0.278 CPU seconds over that interval. The cumulative counters include container startup and evidence sampling. Lowest sampled NAS memory headroom was 12,951 MiB.

The tested Pilot envelope of 1.5 vCPU and 1,280 MiB passed for the worker with one publisher, 204 Zones and four NSG updates. The Full profile needed 23,296 MiB available memory at preflight, above the 13,707 MiB measured on the NAS. Windows Full results follow. [Pilot evidence](worker-sizing-pilot.json)

## Windows Full result

The Windows run passed on 2026-11-30 with all 20,000 Zones, 10,000 Rules, 10,000 Objects and 201 affected NSGs. It used the application tree `b3da5337334c013ee3bc0ee2bf9d7ce91a7be920` from revision `685b7c4a` and the locally verified image `sha256:109d10ede510825d390296c7c9acce97a74208b1abfd1444a5b9f1d5349ca160`. Checkout `9e5ebdb7` adds the earlier preflight report to the unchanged harness at `876adc9b`. Docker Desktop reported cgroup v2, 32 VM CPUs and 130,665,095,168 bytes of VM memory. The runner used local PostgreSQL and synthetic Entra and ARM responses on an internal Docker network.

- Migration through the start of Seed took about 1.7 s. Seed through its cgroup capture took about 134.9 s, including 0.715 s of baseline translation. The first two windows use Windows artifact timestamps.
- The Publication client took about 56.5 s through the cgroup boundary capture, including an edit and the Preview prerequisite. The REST Publication request itself took 49.907 s and returned HTTP 201 with Version 2. Stage 1 made one quota and 201 Policy requests. The Deployment was `queued` with zero ARM writes before the worker started.
- The separate Deployment Worker took 63 min 38.875 s from launch through client verification. The client observed terminal `deployed` after 63 min 35.035 s of polling. Stage 2 was prechecked and made one additional quota and 201 additional Policy requests. The 201 dispatches and 201 confirmations matched by resource in the Audit log. The client checked the immutable V2 facts, all confirmed write timestamps, and agreement among the write target, PostgreSQL checkpoint and provider state. Each write had at least two post-write GETs. The provider observed 40,000 distinct final Readbacks and zero unsupported requests.
- Dispatches ran from 00:35:18 through 00:55:06 UTC. The last confirmation preceded the terminal Audit event by 42 min 2.632 s. The single-subscription fixture used the production 61 ms ARM read spacing, which accounts for a floor of about 40 min 40 s for 40,000 reads. Preflight through cleanup and the pass marker took about 67 min 4 s.

| Cgroup | CPU cap | Memory cap (MiB) | Lifetime peak (MiB) | CPU seconds | Throttled periods | Throttled seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| PostgreSQL | 2 | 4,096 | 2,748.23 | 416.008 | 8 | 0.124 |
| Seed | 2 | 6,144 | 545.29 | 7.966 | 7 | 0.312 |
| API | 2 | 4,096 | 1,194.72 | 39.276 | 10 | 1.092 |
| ARM fixture | 1 | 2,048 | 210.17 | 25.295 | 16 | 1.016 |
| Worker | 2 | 4,096 | 445.29 | 157.175 | 5 | 0.257 |
| Client | 1 | 768 | 191.14 | 7.488 | 13 | 0.441 |

All roles had zero OOM events, OOM kills and memory-cap hits, with swap disabled at the cgroup level. The host and VM sampled minima were 126,216 MiB and 114,959 MiB available. The tighter drive stayed above 33.28 GiB free. The runner exited zero, wrote `passed`, and a separate Docker check found no containers, networks or named volumes for the run.

At the post-Publication boundary the API had consumed 16.430 CPU seconds and reached its 1,194.72 MiB lifetime peak. PostgreSQL had consumed 149.273 CPU seconds through that boundary, including migration and Seed. During the worker window, PostgreSQL used another 266.735 CPU seconds and the still-running API used 22.846 CPU seconds. The worker averaged about 0.041 CPU cores over its full window. These CPU deltas include startup or background work and sampling. The lifetime memory peaks are separate per-cgroup maxima and may occur at different times.

The 2 vCPU and 4 GiB worker cap passed at the registered target with one publisher, one Environment and synchronous successful writes. This run measures the separate Deployment Worker and its supporting services. The 20-editor Preview SLO is a separate benchmark. [Windows Full evidence](worker-sizing-windows-full.json)
