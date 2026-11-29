# Preview load test (#128)

The HTTP harness measures the interval from starting a Rule PUT to reading a ready summary for that same editor, Change set and revision. The interval includes request parsing, optimistic concurrency, the edit response, the database debounce, worker queueing, translation, persistence and client polling. The Preview pool belongs to the API process. The separate deployment worker receives no jobs during this experiment.

## Reproduce

Use Node 24, the pinned pnpm and PostgreSQL 17 client/server tools on PATH. The scripts in `apps/server/bench` are opt-in. Run commands from the repository root.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm exec tsc -b apps/server
corepack pnpm --filter @nsgfw/web run bundle
apps/server/bench/smoke.sh
corepack pnpm exec playwright install chromium
BENCH_UI=1 apps/server/bench/smoke.sh boundary
```

Each native run starts a temporary PostgreSQL cluster with a private Unix socket, migrates a new schema and serves the compiled web bundle and API over loopback. The optional untimed Chromium check reads the commit bar after a real 201-NSG edit. It sends the same refresh event as a successful write in the editor.

For a small concurrency pilot, provision the same checkout and compiled artifacts, with `node:24-bookworm-slim` and `postgres:17-alpine` available locally. Run `apps/server/bench/isolated.sh pilot checkout`. The script mounts the checkout read-only in the Node container. On a shared Mac, schedule the pilot after higher-priority runs. The script claims the common heavy lock and exits if another run owns it. It checks host disk and memory headroom and VM memory availability throughout the run.

For the design target, use an isolated Linux runner with local Docker, cgroup v2, Bash, Python 3, 8 vCPU, 16 GiB RAM and 20 GiB free disk for checkout, image build and logs. This is a proposed experiment budget. The dedicated GitHub run below records the full fixture in a different CPU envelope.

```sh
docker build -t nsgfw:preview-load .
docker pull postgres:17-alpine
set -o pipefail
apps/server/bench/isolated.sh full nsgfw:preview-load | tee preview-load.log
```

The database login owns the disposable schema. Application authorization uses the normal session and Editor checks. The seed, PostgreSQL, API and client run in separate containers on an internal network with no published ports. The full run caps the seed at 2 vCPU/6 GiB, PostgreSQL at 2 vCPU/4 GiB, API at 2 vCPU/4 GiB, and the clients collectively at 2 vCPU/3 GiB. The seed exits before the API starts. Each container has a 160-PID limit, a read-only root, 32 MiB temporary space and a memory-plus-swap limit equal to its memory limit. The database stores data on a 2 GiB tmpfs charged to its memory limit. The script reports image IDs, API peak memory and CPU throttling, checks OOM flags, and removes its containers and network on exit. Setup has a 30-minute deadline and the client stage has a 90-minute deadline. A setup failure produces no latency result.

## Workload and acceptance

The full estate contains 20,000 Zones with distinct /24 prefixes and Managed NSGs. Each of 10,000 enabled outbound Rules allows two Zones to reach its own unique IP Object. The seed translates the baseline, checks the resolved address and Rule ID on every NSG and persists a current-engine Version, placements, version facts and matching deployed state. Each measured edit creates a Rule referencing 1, 200 or 201 distinct source Zones and a destination Object outside those source Zones' baseline rules. This fixture exercises strict egress and IP Objects. It does not cover group expansion, peering, private endpoints or deployment writes.

Each wave creates independent signed-in principals with an explicit instance-scope Editor assignment and no instance-admin claim and independent drafts. Editors get their workspace tokens before timing and start their PUTs concurrently. The first wave includes cold Preview workers. Each client polls the ordinary summary endpoint, waits 75 ms between pending responses and enforces a 90 s total deadline. After every client finishes, the harness reads the immutable artifacts and checks the recorded edit, the exact NSG set and added outbound allow rules with the resolved destination. A case above 200 also requires an observed pending summary on every sample.

| Profile | Zones / Rules / Objects | Concurrent editors | Waves per size | Touched NSGs |
| --- | ---: | ---: | ---: | --- |
| Smoke | 8 / 4 / 4 | 2 | 1 | 1, 3 |
| Boundary | 204 / 102 / 102 | 2 | 1 | 1, 200, 201 |
| Pilot | 204 / 102 / 102 | 20 | 1 | 1, 200, 201 |
| Full | 20,000 / 10,000 / 10,000 | 20 | 5 | 1, 200, 201 |

The full run takes 100 observations per NSG count. The nearest-rank p95 must be at most 2 s through 200 and at most 60 s above 200. Deadline, HTTP, revision and artifact failures count as infinite latency in the percentile and fail the case independently. Seed, session creation, workspace-token reads, artifact verification and the Chromium observation are outside the timer. The JSON lines include individual edit/ready times, pending observations, errors and timeouts. PostgreSQL statement statistics are sampled around each timed wave.

## Mac results, 29 November 2026

Application base `7e7c7a1fca937bd4bbf8fef1b3a17641e600e698`, Apple M3 Max, macOS 27.2.1, Node 24.22.2 and PostgreSQL 17.11. The native smoke had p95 894 ms at one NSG and 536 ms at three, with four successful samples. A second temporary cluster hosted the boundary run.

| Changed NSGs | Edit responses (ms) | Edit to ready (ms) | Pending reads | Errors / timeouts |
| ---: | --- | --- | --- | --- |
| 1 | 37, 41 | 894, 893 | 10, 10 | 0 / 0 |
| 200 | 24, 19 | 691, 691 | 8, 8 | 0 / 0 |
| 201 | 20, 19 | 769, 769 | 9, 9 | 0 / 0 |

Chromium showed **Computing Preview…** and then **201 NSGs** on the same commit bar. Precomputing the 204-Zone baseline took 11.8 ms. Across two concurrent requests the costliest database statement rebuilt the pinned translation from version facts, taking 21–22 ms in total per wave. The 500 ms debounce accounts for most of the boundary latency. The API reached 388 MiB peak RSS over the run including the subsequent browser check. These two-editor samples verify behavior and expose the query cost before scaling.

### Isolated 20-editor pilot and sizing decision

The pilot used Linux arm64 in the Mac Docker VM (6 vCPU, 7.74 GiB). Node 24.22.3 and PostgreSQL 17.12 ran in separate containers. API had 1.5 vCPU and 1,280 MiB, PostgreSQL 1 vCPU and 768 MiB including 192 MiB of tmpfs data, and the HTTP clients shared 1 vCPU and 768 MiB. Each had a 160-PID ceiling. The seed had 2 vCPU and 640 MiB. The host guard required 12 GiB free disk and a 40% system memory-free reading. The VM required 4 GiB available before seeding and 2 GiB during the pilot. After the run all test containers and the isolated network were removed.

| Changed NSGs | Samples | PUT p95 | Edit to ready p95 | Above case deadline¹ | Errors / timeouts |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 20 | 285 ms | 4,259 ms | 16 | 0 / 0 |
| 200 | 20 | 203 ms | 3,653 ms | 15 | 0 / 0 |
| 201 | 20 | 172 ms | 4,633 ms | 0 | 0 / 0 |

¹ The case target is 2 s or 60 s. The harness also enforces a 90 s client timeout. All 60 revisions produced the expected artifacts. At 201 NSGs each editor saw between 4 and 39 pending responses. The client exited with status 1 for the two missed latency targets. All container OOM flags were false.

The API cgroup peaked at 338,735,104 bytes (323 MiB) and consumed 8.33 CPU seconds, including startup. CFS recorded 20 ms of throttling over the run. At 200 NSGs the PUT p95 was 203 ms, leaving most of the observed delay after the edit response. The pool admits at most two jobs per API replica. A burst of 20 drafts must share those slots after the debounce. PostgreSQL reconstructed the same pinned translation 20 times per burst. Cumulative execution time for that query was 437, 617 and 819 ms for the three bursts. The corresponding advisory-lock calls accumulated 316, 465 and 182 ms. These are sums across backends. They cannot be added to the client p95. Individual samples and normalized statement statistics are in [the measurement data](preview-load-results.ndjson).

**API sizing.** Exclude the tested single replica at 1.5 vCPU / 1,280 MiB for the ≤200 NSG target. Even this 204-Zone estate missed it. Extra memory alone has little support from the pilot. The full runner starts the API at 2 vCPU / 4 GiB as an experiment and records resource consumption separately from the load generator and database. Full-scale evidence is required before selecting a production replica size or count. Reusing a pinned translation across drafts or changing pool concurrency would require a separate change and measurements for cache invalidation, PostgreSQL contention and worker memory.

**Worker sizing.** The standalone worker runs Commit and Deployment work. Every timed edit here went to the worker-thread pool inside the API. The experiment yielded no standalone worker CPU or memory observation. A production worker size requires a separate Commit/Deployment-plan measurement at the same estate size. No Azure deployment or infrastructure configuration was changed.

The Mac pilot left the full 300-sample experiment for a dedicated runner. The GitHub results below complete the experiment. Production sizing remains open.

### GitHub-hosted design-target profile

The opt-in Dedicated Preview load workflow runs a single estate on the public repository's standard ubuntu-24.04 runner. It pulls the anonymous, digest-pinned application image from release #169 and mounts the checkout's benchmark files. Select the workflow's confirmation input to start it after it reaches the default branch. Its initial feature-branch test requires the exact experimental branch, a workflow or benchmark change and the commit message marker `[run dedicated preview]`.

After both image pulls, the runner checks available memory, free disk and CPU count. It reserves 2 GiB for the host, caps the workload budget at 12 GiB, assigns a third to PostgreSQL, and splits the rest between concurrent API and client processes. The seed uses that remaining budget before those two processes start. The full fixture, waves, revision checks and thresholds come from the same full profile. The job's artifact contains phase timestamps/durations, per-role memory observations, cgroup exit diagnostics and the samples reached before termination. A seed or setup failure leaves the affected samples unmeasured.

Run [46216542714](https://github.com/mfgAkilae/nsgfw/actions/runs/46216542714) at `70e19fc` completed 0/300 samples. The host reported 4 vCPU, 14,732 MiB available memory and 89,372 MiB free disk. PostgreSQL did not start because Docker rejected compression with a single local log file. The replacement run disables compression and tests the identical logging options in a disposable container before starting PostgreSQL.

### Full estate on the standard GitHub runner, 29 November 2026

[Run 46216659557](https://github.com/mfgAkilae/nsgfw/actions/runs/46216659557) executed commit `0836b64e72afa054719d967f64379aeddcf808f6` with the #169 application digest. After the pulls, the host reported 4 vCPU, 14,745 MiB available RAM and 89,372 MiB free disk. The logging preflight passed. The seed process completed in 30.78 s. It translated 20,000 Zones, 10,000 Rules and 10,000 effective Objects in 880 ms, persisted 50,000 rule-base rows and 180,001 version-fact rows, and populated deployed state. The client process ran for 1,499.65 s. The harness recorded 1,535 s and the GitHub job took 26 min 1 s.

| Changed NSGs | Samples | Edit PUT HTTP 500 | 90 s client timeouts | Validated artifacts | p95 |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 100 | 50 | 50 | 0 | unbounded |
| 200 | 100 | 50 | 50 | 0 | unbounded |
| 201 | 100 | 50 | 50 | 0 | unbounded |

Each case completed five waves of 20 independent editors. All 150 clients that timed out observed the pending summary for their revision. At 201 NSGs those clients read between 351 and 377 pending responses each. Zero samples reached ready within the deadline, so full-scale artifact correctness remains unverified. The separate small boundary run above observed the visible Chromium progress display.

| Container | vCPU limit | Memory limit (MiB) | Lifetime cgroup memory peak (bytes) | OOM kills |
| --- | ---: | ---: | ---: | ---: |
| Seed | 3 | 8,192 | 445,259,776 | 0 |
| PostgreSQL | 1 | 4,096 | 2,054,537,216 | 0 |
| API including Preview pool | 2 | 6,144 | 1,490,468,864 | 0 |
| Clients combined | 1 | 2,048 | 336,953,344 | 0 |

PostgreSQL consumed 1,502.98 CPU seconds during the 1,535 s experiment, close to its single-core allocation. The API consumed 386.36 CPU seconds. The captured PostgreSQL log shows repeated statement-timeout cancellations while reading the pinned `version_translation`. In the final 201-NSG wave, 56 rule-base reads accumulated 34.78 s of database execution. The error bodies of the failed PUTs were empty, so their exact causes cannot be assigned from the Artifact.

This configuration fails all three SLOs. It provides evidence to investigate how the Preview reads each pinned Version under concurrent edits and to measure database CPU separately before increasing API capacity. It provides no passing production API size. Standalone worker sizing still requires its own Commit or Deployment-plan measurement.

The [sample records](preview-load-github-46216659557.ndjson) contain the 300 distinct sample IDs, 15 wave profiles and three acceptance summaries. The [GitHub artifact](https://github.com/mfgAkilae/nsgfw/actions/runs/46216659557/artifacts/15292597485) also contains the resource timeline and exit diagnostics. The downloaded log's SHA-256 is `481830279a0b72f64101c2e991b0e126cf37a60fe501c612f301511898f5a028`.
