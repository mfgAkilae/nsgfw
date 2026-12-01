# Issue 128 Preview slots and container size

Application commit `29cb5350` makes the API's Preview worker threads
configurable with `NSGFW_PREVIEW_WORKERS`, starts them with the process and
keeps them loaded with the head Version. This page records the Full Estate
waves that chose the thread count and the container sizes. The control arms
ran the previous commit `b657ac82` with its two lazily started threads.

**Result.** No measured configuration met the 2 s p95 for 200 NSGs. The best
200-NSG wave reached 2.48 s. All 201-NSG waves finished within 3.2 s, far inside their
60 s limit, and showed the computing state. Every artifact matched the
uncached oracle, and no lease release, statement timeout or OOM occurred.

## Load and metric

Each wave seeds 20,000 Zones, 10,000 Rules and 10,000 Objects, signs in 20
Editors and waits before the burst, as a long-running replica would. Each
Editor then adds one Rule that touches 200 or 201 managed NSGs. Edit→ready runs
from the start of the Rule PUT to the first `GET /api/change-sets/current/preview`
that reports the ready summary, with the client polling every 75 ms. It
includes the PUT, as in the earlier issue 128 measurements. The p95 is rank 19
of 20.

The earlier harness ran all 20 Editors in one Node thread. That thread parsed
each ~12 MB Rule workspace response in turn, which added up to 0.3 s to the
last PUTs. The **parallel** client gives each Editor its own thread, like its
own browser, and measures the same interval. The single-thread client is kept
for comparison with earlier evidence.

## Results

Native arms ran on a 14-core Apple M3 Max (10 performance cores) without CPU
limits, with PostgreSQL 17 on the same host. Container arms ran the API in
Colima (6 vCPU, 8 GiB) with Docker CPU and memory limits, while PostgreSQL and
the client stayed native. Times are seconds. *Slots × replicas* counts Preview
threads per API process and processes. *PUT end→worker start* covers the
500 ms debounce, waiting for a free slot and the claim.

| Arm | Platform | Client | Slots × replicas | NSGs | Edit→ready p50 | p95 | Within target | PUT p95 | PUT end→worker start p95 | Service warm p95 | Service cold p95 | API RSS peak GiB | Artifacts = oracle |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ctl-200-s15 | native | single | 2 lazy × 1 | 200 | 4.72 | 6.27 | 0/20 | 1.37 | 4.54 | 0.33 | 2.01 | 2.16 | 20/20 |
| s2-200-s15 | native | single | 2 × 1 | 200 | 3.07 | 4.75 | 4/20 | 1.35 | 3.02 | 0.51 | – | 2.00 | 20/20 |
| s4-200-s15 | native | single | 4 × 1 | 200 | 2.26 | 3.11 | 7/20 | 1.42 | 1.34 | 0.58 | – | 3.26 | 20/20 |
| s6-200-s15 | native | single | 6 × 1 | 200 | 2.04 | 2.64 | 9/20 | 1.43 | 0.86 | 0.64 | – | 3.95 | 20/20 |
| s8-200-s15 | native | single | 8 × 1 | 200 | 2.05 | 2.48 | 8/20 | 1.47 | 0.76 | 0.74 | – | 4.71 | 20/20 |
| s12-200-s15 | native | single | 12 × 1 | 200 | 2.30 | 2.65 | 4/20 | 1.58 | 0.70 | 1.16 | – | 6.01 | 20/20 |
| s4-200-i90 | native | single | 4 × 1, 90 s idle | 200 | 2.61 | 3.46 | 4/20 | 1.76 | 1.33 | 0.59 | – | 3.27 | 20/20 |
| s2x2-200-s15 | native | single | 2 × 2 | 200 | 2.24 | 3.02 | 8/20 | 1.39 | 1.33 | 0.54 | – | 3.63 | 20/20 |
| s4x2-200-s15 | native | single | 4 × 2 | 200 | 2.05 | 2.49 | 8/20 | 1.49 | 0.73 | 0.80 | – | 4.91 | 20/20 |
| s2x4-200-s15 | native | single | 2 × 4 | 200 | 2.41 | 2.87 | 0/20 | 2.01 | 0.88 | 0.89 | – | 5.72 | 20/20 |
| s4-201-s15 | native | single | 4 × 1 | 201 | 2.27 | 3.19 | 20/20 | 1.40 | 1.37 | 0.59 | – | 2.78 | 20/20 |
| s8-201-s15 | native | single | 8 × 1 | 201 | 2.07 | 2.47 | 20/20 | 1.45 | 0.78 | 0.70 | – | 4.48 | 20/20 |
| s4x2-201-s15 | native | single | 4 × 2 | 201 | 2.00 | 2.45 | 20/20 | 1.44 | 0.77 | 0.75 | – | 5.15 | 20/20 |
| ctlp-200-s15 | native | parallel | 2 lazy × 1 | 200 | 4.79 | 6.40 | 0/20 | 1.15 | 4.88 | 0.33 | 2.02 | 1.91 | 20/20 |
| s4p-200-s15 | native | parallel | 4 × 1 | 200 | 2.36 | 3.12 | 6/20 | 1.20 | 1.56 | 0.63 | – | 3.10 | 20/20 |
| s6p-200-s15 | native | parallel | 6 × 1 | 200 | 2.03 | 2.63 | 8/20 | 1.21 | 1.12 | 0.63 | – | 3.74 | 20/20 |
| s8p-200-s15 | native | parallel | 8 × 1 | 200 | 2.04 | 2.61 | 9/20 | 1.18 | 1.01 | 0.80 | – | 4.45 | 20/20 |
| s2x2p-200-s15 | native | parallel | 2 × 2 | 200 | 2.26 | 2.95 | 8/20 | 0.85 | 1.74 | 0.53 | – | 3.82 | 20/20 |
| s3x2p-200-s15 | native | parallel | 3 × 2 | 200 | 2.15 | 2.66 | 8/20 | 0.96 | 1.37 | 0.64 | – | 4.30 | 20/20 |
| s4x2p-200-s15 | native | parallel | 4 × 2 | 200 | 2.11 | 2.52 | 8/20 | 0.84 | 1.33 | 0.80 | – | 5.12 | 20/20 |
| s4p-201-s15 | native | parallel | 4 × 1 | 201 | 2.32 | 3.13 | 20/20 | 1.18 | 1.67 | 0.60 | – | 3.29 | 20/20 |
| d4s3-200-par | container, 4 vCPU / 6 GiB | parallel | 3 × 1 | 200 | 3.12 | 4.28 | 3/20 | 1.82 | 2.17 | 0.91 | – | 2.70 | 20/20 |
| d4s4-200-par | container, 4 vCPU / 6 GiB | parallel | 4 × 1 | 200 | 2.99 | 3.82 | 0/20 | 1.85 | 1.76 | 1.09 | – | 3.32 | 20/20 |
| d3s3x2-200-par | container, 3 vCPU / 3 GiB each | parallel | 3 × 2 | 200 | 2.75 | 3.59 | 4/20 | 1.27 | 1.94 | 1.00 | – | 3.64 | 20/20 |

Every new-commit arm served all 20 Previews from retained inputs. The control
arms loaded the first two cold. After 90 s of idle time, longer than the 60 s
retention, all four threads were still loaded: their 20 s rechecks reused the
retained inputs in 80 to 110 ms. API RSS peak sums all replicas. The container
arms' cgroup `memory.peak` matched their RSS peak (4 slots: 3.33 GiB).

## Where the time goes

The p95 Editor of `s4x2p-200-s15`, the best parallel arm, spent:

| Step | Seconds |
| --- | ---: |
| Rule PUT, including the queue for one of four write admissions per replica | 0.84 |
| Commit to the end of the 500 ms debounce | 0.39 |
| Waiting for one of eight slots | 0.96 |
| Preview service on loaded inputs | 0.31 |
| Poll until ready | 0.02 |
| **Edit→ready** | **2.52** |

* **Rule PUT.** Each replica admits four Rule writes at a time
  (`ruleWriteLimit` in `apps/server/src/rule-routes.ts`). With the parallel
  client, start-to-commit grew in steps of four, about 0.12 s each. A second
  replica cut the PUT p95 from 1.20 s to 0.84 s. More slots or more replicas
  did not shorten the single-thread client's PUTs, which its parsing bounded.
* **Debounce.** The trigger from migration 008 makes a request due 500 ms
  after its revision commits. The commit lands 0.1 to 0.2 s before the PUT
  returns, so every Editor waits at least 0.3 s after its PUT.
* **Slot queue.** Twenty Previews arrive within about one second. With eight
  slots, the last group waits for two earlier groups.
* **CPU.** A wave costs the API 10 to 15 CPU seconds. Natively, six or eight
  slots used 4.7 to 5.8 cores. With more threads than performance cores the
  service slowed: twelve slots doubled the service p95. Under a 4 vCPU limit,
  four slots beat three (3.82 s against 4.28 s). PostgreSQL used 1.0 to 2.0
  cores during the native waves.
* **Memory.** Before the burst, RSS grew by about 345 MiB per loaded slot from
  a 370 MiB base. The burst added the Rule workspace responses: the peak grew
  by about 410 MiB per slot from a 1.2 GiB base.

Without any slot queue the same p95 Editor would need about 1.6 s
(0.84 + 0.39 + 0.31 + poll). Reaching 2 s therefore needs about one free
slot per Editor in the burst, enough CPU to keep the service near 0.3 s, and
PUTs that do not queue behind four admissions per replica. Five 4 vCPU
replicas would provide 20 slots and 20 admissions. That was not measurable on
this host, and PostgreSQL would need more than its current two vCores.
Shortening the 500 ms debounce or the PUT's response would also help. Each
changes product behavior and is outside this measurement.
[Issue 212](../preview-target-212/README.md) measured both and a higher write
admission at the chosen container shape: all together reached 2.89 s, and
the 150 ms debounce and the minimal answer became the defaults.

## Chosen sizes

* **Azure installation** (`infra/installation`): two replicas of the combined
  `all` container, each with 4 vCPU and 8 GiB and four Preview slots
  (`NSGFW_PREVIEW_WORKERS=4`). 4 vCPU and 8 GiB is the largest Consumption
  size. One such replica measured 3.82 s. Two replicas halve the write
  admission queue and double the slots, which the native pair arms showed
  (2.52 s against 3.12 s). The 3 vCPU container pair measured 3.59 s. Each
  replica peaks near 3.4 GiB for the API plus the Deployment Worker's measured
  0.45 GiB ([worker sizing](../worker-sizing.md)), within 8 GiB. The
  Deployment lease lets only one worker write an Environment.
* **Compose** (`infra/compose`): `api` limited to 4 vCPU and 8 GiB, which gives
  four slots by default, and `worker` unchanged at 2 vCPU and 4 GiB from its
  Full Estate run.
* **Default thread count**: one per CPU the process may use, at most four.
  Node bounds `os.availableParallelism()` by the container's cgroup CPU quota.
  The cap keeps an unlimited host from holding 350 MiB per core.

## Limits

* The Mac's cores are faster than Container Apps vCPUs. The container arms ran
  inside a VM with its own overhead. Neither reproduces Azure; confirm the
  p95 on a deployed Instance.
* In the combined container the Deployment Worker shares the process with the
  API. A Deployment during a burst was not measured. Separate `api` and
  `worker` apps would need a second database identity with API-only grants,
  because the API refuses to start with a role that can update the worker
  columns of `audit_verification`.
* The first runs of `d4s3-200-par` and `d3s3x2-200-par` coincided with outside
  load on the host (15-minute load average 54) and took twice the CPU time.
  They are archived as `loaded-*` and were repeated at a load average of 3.6.
* Container arms have no PostgreSQL CPU samples.

## Files

* [results/arms.csv](results/arms.csv): one row per arm. [results/variants.csv](results/variants.csv) lists platform, client, slots, replicas and limits.
* [results/samples.csv](results/samples.csv): one row per Editor, with the step timings, cache state, process and artifact digests.
* [results/summary.json](results/summary.json): all percentiles, warm-up, CPU, memory and dispatcher figures per arm.
* [results/observations.tar.gz](results/observations.tar.gz): client, worker, dispatcher, event loop, sampler, Audit, oracle, statement and cgroup records of every arm.
* [results/s4x2p-200-s15.persisted.ndjson.gz](results/s4x2p-200-s15.persisted.ndjson.gz): the persisted Previews of the best parallel arm.

## Reproduce

The scripts expect Homebrew PostgreSQL 17 and Node 24, the offline pnpm store,
Colima with Docker for the container arms, and a repository that holds the
harness commits `6c92c41e`, `d62d5302`, `0794d928` and `4842c72d`. The shared
Mac heavy lock at `/private/tmp/nsgfw-mac-heavy.lock` serializes builds and
waves. `locked.py` refuses to start below 3 GiB free disk or 40 % free memory
and aborts below 1.25 GiB or 40 %. Each arm creates and removes its own
PostgreSQL cluster on port 55942.

```sh
set -eu
repo=$(git rev-parse --show-toplevel)
evidence="$repo/docs/performance/preview-slots-29cb5350"
run=$(mktemp -d /private/tmp/nsgfw128-slots-run.XXXXXXXX)
mkdir -p "$run/out" && cp -R "$evidence/repro" "$run/repro"
git -C "$repo" worktree add --detach "$run/src" 29cb535079cda3ae3a8c42fb062dd606ebd9595e
git -C "$repo" worktree add --detach "$run/ctl" b657ac82cb9ca757d1c4a8f9cfa01ab20331acde
for c in src ctl; do
  mkdir -p "$run/out/build-$c"
  python3 "$run/repro/locked.py" "build-$c" "$run/$c" bash "$run/repro/build.sh" "$run/out/build-$c"
  (cd "$run/$c" && bash "$run/repro/prepare.sh" "$run/repro" "$repo")
done
cd "$run"
bash repro/matrix.sh < repro/matrix-native-single.txt
bash repro/matrix.sh < repro/matrix-native-parallel.txt
# Container arms: a checkout below $HOME, which Colima mounts at the same path.
docker="$HOME/.cache/nsgfw128-docker/src"
mkdir -p out/build-docker "$(dirname "$docker")"
python3 repro/locked.py build-docker "$run" bash repro/docker-setup.sh "$repo" 29cb535079cda3ae3a8c42fb062dd606ebd9595e "$docker" "$run/out/build-docker"
bash repro/docker-matrix.sh "$docker" < repro/matrix-container.txt
cut -d' ' -f1 repro/matrix-native-*.txt repro/matrix-container.txt | xargs python3 repro/summarize.py out results
```

[editor.mjs](repro/editor.mjs) and [prepare-par.py](repro/prepare-par.py)
build the parallel client from the pinned single-thread client.
[summarize.py](repro/summarize.py) asserts each artifact digest against the
uncached oracle and that each Preview covers all affected NSGs.
Issue 212 added an optional SETTINGS column to the matrix files; lines
without it run as before. See [its measurement guide](../preview-target-212/MEASURE.md).
