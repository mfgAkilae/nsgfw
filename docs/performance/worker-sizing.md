# Separate worker sizing for #128

The workload uses Schema 034 (`7415a181`) with the Fact Reader from `ac2ce0c2` applied as `685b7c4a`. It reuses the estate and session helpers from `perf/128-dedicated-runner` at `6c92c41e` and the repository's ARM Deployment fixture. The Windows Preview evidence at `d62d5302` measures the API and its internal Preview threads. It supplies neither worker measurements nor a diagnosis for the Full Estate HTTP 500s.

| Profile | Zones | Rules | Objects | Changed NSGs | Publishers |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pilot | 204 | 102 | 102 | 4 | 1 |
| Full | 20,000 | 10,000 | 10,000 | 201 | 1 |

The client uses an authenticated synthetic administrator Session, edits through the API and publishes V2 through `POST /api/versions`. The normal Commit thread and Stage 1 gate use the production permission scope, Drift comparison, quota check and Policy check against local controlled ARM responses. The worker starts only after Publication queues the Deployment. It uses the production worker entry point, a restricted PostgreSQL role, pg-boss, the Deployment planner, Stage 2, ARM dispatch permits and final readbacks. Commit calculation is charged to the API cgroup and Deployment execution to the worker cgroup. The bootstrap supplies only the Recovery observation, synthetic token credential and HTTP transport for the local provider. Drift and inventory schedules are seeded outside the measurement window to focus on Deployment. The synthetic topology puts the Zones in one Environment and uses synchronous NSG PUT responses. This workload models neither Azure networking limits nor provider latency, failures, or concurrent deployments.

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
