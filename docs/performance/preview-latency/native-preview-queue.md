# Issue 128 Preview queue timing on 039a

The starting commit is `ba8f2b23b0d0d67c5b91f8db53558d7d5106f354`. The experiment uses the [native validation harness](native-validation.md) with an unchanged 20-editor, one-NSG wave on the full 20,000-Zone, 10,000-Rule and 10,000-Object fixture. Both arms use fresh native PostgreSQL 17.11 clusters and Node 24.22.2 on the same 36 GiB arm64 Mac (10 performance and 4 efficiency cores, `availableParallelism() = 14`). The REST API uses its default two Preview worker threads. No separate deployment or Worker service ran, so this experiment measures Preview capacity in the API process only. No external provider ran.

## Method

Keep the existing Rule PUT, polling and persisted artifact assertions. Select the 1-NSG wave in the native overlay. In the diagnostic build, return each claimed row's `due_at` and PostgreSQL claim timestamp with the existing claim result. Record timestamps immediately before and after the claim call, at worker dispatch and acknowledgment, and at source-load, materialization, compute and persistence boundaries. Join these to client samples by Change set ID. Record successful Rule edit transactions when the server observes COMMIT complete. Include claim and renewal statements in the existing `pg_stat_statements` delta, and capture `process.threadCpuUsage()` across materialization through persistence on each Preview thread.

The revision trigger schedules 500 ms from its write. Part of that time can pass before COMMIT. The remaining debounce uses the difference between the due time and observed COMMIT, floored at zero. The eligible interval starts at the later of those times, bounded above by claim start because the commit observation is an application timestamp. During that interval, count time where both worker slots are assigned. When the baseline lacks a release trace, bound its occupancy between the last known completion or dispatch and the next assignment of that slot. A free-slot interval can include polling, main-loop delay, lease maintenance, or dispatch of earlier eligible jobs. It does not measure a single cause.

## Change

The worker persists the artifact and removes the request before posting its completion message. A concurrent renewal can therefore find no request even when the job finished successfully. The API now gives the matching completion message until the next scheduled tick to clear the slot before terminating the worker. A still-unacknowledged lease loss cancels the worker and releases the old claim as before. The claim token still fences persistence. The 100 ms polling interval, 15 s lease duration, 500 ms debounce, revision coalescing, and two-slot limit are unchanged.

## Results

| Measurement | Baseline | Candidate |
| --- | ---: | ---: |
| Verified persisted artifacts | 20/20 | 20/20 |
| Edit to ready p95 | 11.20 s | 12.13 s |
| PUT p95 | 3.65 s | 3.67 s |
| Remaining debounce after observed COMMIT, median | 136 ms | 155 ms |
| Eligible to claim, median | 4.46 s | 5.38 s |
| Both slots assigned during eligible wait, median | 2.35–3.90 s | 5.14 s |
| At least one slot free during eligible wait, median | 0.56–2.65 s | 0.24 s |
| Backlogged handoff after acknowledgment, median | 54 ms | 52 ms |
| Successful claim round trip p95 | 18 ms | 1 ms |
| Parent renewal round trip, median / p95 | 0.3 / 39 ms | 0.3 / 40 ms |
| Worker load / materialization / compute, median | 279 / 36 / 322 ms | 425 / 38 / 327 ms |
| Worker persistence, median | 26 ms | 27 ms |
| Worker CPU across materialization and persistence, median | 362 ms | 367 ms |
| API process CPU / peak RSS, including Preview threads | 35.45 s / 2.67 GiB | 33.20 s / 2.66 GiB |

Both arms had zero HTTP errors and zero timeouts. Baseline worker-stage timings cover 19 jobs. Two slot releases lacked acknowledgment traces, so the occupancy figures are bounds. The baseline captured three cold worker starts and four pinned translation loads. In the candidate, both renewal misses were followed by their matching worker acknowledgments within 1 ms of detection, with zero cancellations. The candidate captured two cold starts and two pinned translation loads. [Baseline samples](native-preview-queue-baseline.csv) and [candidate samples](native-preview-queue-candidate.csv) carry the per-job timings.

PostgreSQL spent about 1 ms on 26 claims per arm and 17 ms versus 10 ms on renewal statements. Parent RTTs also include event-loop scheduling. The process-wide event-loop delay p95 was 30 ms and 29 ms, respectively. Deployed-state SQL was fresh on every job and took 5.41 s versus 7.49 s cumulative database execution. Preview input loads were slower in the candidate. This wave supports avoiding unnecessary worker teardown. It showed no end-to-end latency gain.

The two slots remained assigned for most of the candidate's eligible wait. The 20 worker CPU observations add up to 7.97 CPU-seconds from materialization through persistence, which alone needs approximately four cores of sustained execution to fit inside two seconds under ideal overlap. That excludes PUT, input loading and database contention. PUT p95 already exceeds the 2 s design target. These results do not characterize the memory or service time of additional Preview threads or a separate Worker service, or justify changing either capacity. The 200-NSG comparison was deferred because the 1-NSG result remains far from target.
