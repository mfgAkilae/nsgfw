# Issue 128 native focused Preview timing

Baseline product commit is `98ec688f64a02bbb9a192bd78766309483adb336`. The candidate defers Tool Path evaluator construction until the first configured path. The fixture configures zero Tool Paths. In that case the Preview still records the `missingToolPaths` hold with an empty result list. Configured paths still evaluate both Versions. Each worker still loads current draft operations, observed and deployed state, and policy from PostgreSQL.

## Method

Both arms ran one 20-editor wave on the same arm64 Mac with 14 logical CPUs, 36 GiB RAM, macOS 27.2.1, Node 24.22.2, and PostgreSQL 17.11. Node and PostgreSQL ran natively with host scheduling and no container CPU or memory caps. The earlier Windows Docker Desktop evidence used capped Linux containers and a tmpfs database. Here each arm used a fresh loopback-only PostgreSQL cluster on local disk with `pg_stat_statements` enabled, one heavy lane under the shared Mac lock, and the product's two Preview worker threads. The fixture had 20,000 Zones, 10,000 Rules, and 10,000 Objects. Each editor affected one NSG.

The runner used `apps/server/bench/estate.mjs` from `6c92c41e`, the [Windows setup module](https://github.com/mfgAkilae/nsgfw/blob/d62d5302/docs/performance/windows-128/setup.mjs), and the [focused client and diagnostic API](../preview-pool-repro/README.md). For the native run, the setup module pointed to the fresh loopback cluster, and its Docker-only limit assertions were bypassed. The focused client used the preseeded database and forked the API on an ephemeral loopback port. Both arms ran the real HTTP Rule PUT and polled the current revision Preview. The unchanged follow-up GET asserted the persisted artifact's ready status, edit name, affected NSG and expected allowed destination. As in the original harness, the timer stopped at the ready response and the subsequent assertions validated each timed sample. The post-wave artifact GETs were outside the timing window.

The client logged its PUT round trip, start time and first ready response. The worker logged timestamps before loading, after loading, after lease renewal plus materialization and compute, and after persistence. Samples were joined by Change set ID. The gap from PUT response to worker start includes any remaining debounce and time awaiting a free worker. The audit timestamp precedes transaction commit and gives a separate estimate of the wait. Neither gap isolates queue wait from debounce or transaction completion. The persistence timestamp is the worker's observation of completion, so a client can observe the committed artifact slightly earlier. Quantiles use nearest-rank p95 and are computed independently for each stage.

## Results

| Stage | Baseline median / p95 | Candidate median / p95 |
| --- | ---: | ---: |
| Edit to ready | 12,659 / 18,005 ms | 11,297 / 16,607 ms |
| Rule PUT | 5,298 / 8,801 ms | 5,161 / 8,601 ms |
| PUT response to ready | 7,292 / 9,256 ms | 6,076 / 8,005 ms |
| PUT response to worker start | 5,852 / 7,996 ms | 4,863 / 6,900 ms |
| Edit audit timestamp to worker start | 6,184 / 8,284 ms | 5,182 / 7,107 ms |
| Worker load | 380 / 1,568 ms | 378 / 1,162 ms |
| Lease renewal, materialization and compute | 932 / 1,066 ms | 774 / 887 ms |
| Worker persistence | 27 / 35 ms | 26 / 32 ms |
| Persistence to observed ready | 56 / 320 ms | 66 / 924 ms |

Both waves verified 20/20 artifacts with zero HTTP errors and zero timeouts. Sample-level timings are in [baseline CSV](native-A.csv) and [candidate CSV](native-B.csv).

In the baseline, the wait from PUT response to worker start accounted for most of the post-PUT latency. The 500 ms debounce explains only part of that gap. Lease renewal, materialization and compute formed the longest median stage within each worker. Skipping unused evaluator construction reduced that stage's median by 158 ms and the observed wave p95 by 1,398 ms. One wave per arm leaves uncertainty about the size and repeatability of the end-to-end gain.

Both waves still made 40 full Rule Base reads, with 8.857 s and 9.184 s of cumulative SQL execution respectively. Deployed-state reads totaled 20 calls and 5.775 s versus 20 calls and 5.360 s. Pinned translation loads were 3 calls totaling 1.830 s versus 2 calls totaling 1.151 s, another source of variation between the waves. SQL times overlap across concurrent requests.

The unchanged 2 s p95 check failed in both arms. PUT latency alone exceeded the target at p95, and the candidate still waited a median 4.863 s after the PUT response before a worker started. The 300-sample benchmark was deferred.

The workspace TypeScript build, scoped ESLint and Prettier, and 183 engine unit tests passed. Both disposable clusters shut down and released their shared Mac lock.
