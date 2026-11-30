# Issue 128 retained Preview policy comparisons

Base commit `299acebcd0429fd4e3b2cf066040fb0729de353f` includes the deployed-row snapshot reader. The native comparison uses the [20-editor REST harness](native-validation.md) at one affected NSG, with 20,000 Zones, 10,000 Rules and 10,000 Objects. Both arms use a fresh loopback PostgreSQL 17.11 cluster, Node 24.22.2 and the same arm64 Mac. The API runs its two default Preview threads. The existing client uses normal PUT and current Preview routes with the same persisted artifact assertions. Only one native lane runs at a time.

## Profile

Instrument the Preview worker with elapsed time and thread CPU around source load, the deployed reader, materialization, both translation contexts, dependency analysis, and the write planner's NSG comparison loop. Use per-database `pg_stat_statements` for full deployed row reads. The instrumented builds collect only diagnostic samples. The production build has no timing hooks. Join driver measurements to client samples by Change set ID.

On the baseline, median CPU was 102 ms for building both coverage contexts, 50 ms for dependency analysis, and 110 ms for the complete NSG comparison loop. The deployed snapshot reader already avoided full row loads on 12 of the 20 jobs. The comparison loop still compared the same deployed and published Rules repeatedly on warm requests.

## Change

Reuse only a successful policy comparison between two exact objects in the frozen deployed and pinned Version snapshots. The worker only enables this when both existing snapshot readers retained their immutable results. Its derived cache uses weak snapshot keys, with no key for an Editor or draft revision. A newly decoded or changed deployed object and a newly compiled draft policy use the full comparison. No negative comparison is retained.

The write planner still visits every target and deployed resource. It still checks ownership, builds all writes and computes Crossing and settle dependencies. Rule dependencies, visibility, capacity, the lease and revision fences, and database snapshot verification keep their existing paths.

The differential tests compare the complete serialized Preview with the reference path for a Crossing and an unrelated deployed NSG. A changed observed row also invalidates a previously successful policy match.

## Results

| Measurement | Baseline | Retained equality |
| --- | ---: | ---: |
| Verified persisted artifacts | 20/20 | 20/20 |
| Edit to ready p95 | 12.30 s | 7.52 s |
| PUT p95 | 1.61 s | 1.57 s |
| Timed worker service, median | 396 ms | 287 ms |
| NSG comparison CPU, median / p95 | 110 / 113 ms | 4 / 117 ms |
| Complete write graph CPU, median | 122 ms | 15 ms |
| Complete Preview compute CPU, median / p95 | 313 / 341 ms | 205 / 378 ms |
| Full deployed state reads / cumulative SQL | 8 / 2.19 s | 4 / 1.06 s |
| Process CPU / peak RSS | 36.96 s / 2.15 GiB | 27.22 s / 2.27 GiB |

Both arms had zero HTTP errors or timeouts. All 20 client samples per arm passed their persisted-Artifact assertions. The worker trace contained 13 baseline and 18 candidate samples. Fourteen instrumented candidate jobs hit the comparison cache and each reused 19,999 equal matches. On cache misses the full comparison remains, which is reflected in the CPU p95. Timed service sums source load, materialization, compute and persistence. The [baseline samples](native-retained-policy-comparison-baseline.csv) and [candidate samples](native-retained-policy-comparison-candidate.csv) include empty worker timing fields where no trace was recorded.

The median policy-comparison saving is supported directly by the timed loop and cache hit count. The observed end-to-ready p95 improvement also includes other differences between these two single waves. In particular, the deployed snapshot reader missed more often in the baseline. The comparison memo does not change that reader. The native p95 is still above the 2 s target. No full acceptance or 300-sample run followed.

TypeScript, web build, Trail, scoped lint and format, 61 engine unit tests, 20 PostgreSQL integration tests and installer grants passed. The integration tests exercised real Preview workers, scoped review, engine transitions, and both deployed and pinned snapshot readers. The native Mac lock was released.
