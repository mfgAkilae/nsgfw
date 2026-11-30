# Issue 128 unchanged Preview catalog context

Base commit `69868fd83e5b3fbd4ce91e62962878c39a0449ed`. This slice targets service time on the real API Preview worker path. It uses the [native queue harness](native-preview-queue.md), with one wave of 20 concurrent independent Editors, one affected NSG per edit, and the full fixture of 20,000 Zones, 10,000 Rules and 10,000 Objects. Both arms used fresh native PostgreSQL 17.11 clusters, Node 24.22.2 and the same 14-logical-core, 36 GiB arm64 Mac. The API ran its two default Preview threads and the existing admission settings. The client retained its normal Rule PUT, current revision polling and persisted artifact assertions.

## Profile

Use per-job monotonic wall timestamps and `process.threadCpuUsage()` around the deployed-state query, materialization, translation contexts, dependency analysis, Preview diff and write planner. Join these measurements to client results by Change set ID. Use `pg_stat_statements` for server SQL execution times, and report worker CPU during the deployed-state query separately. Drivers can decode rows while PostgreSQL is still streaming the result, so the SQL and worker measurements can overlap. API process CPU and maximum RSS include both worker threads, startup and the post-wave artifact checks. Quantiles use nearest-rank p95.

In the baseline, the fresh deployed-state query took 279 ms median wall time and 164 ms median worker CPU. PostgreSQL recorded 5.95 s of execution across the 20 calls. The Preview compute stage used 320 ms median worker CPU, including 186 ms for translation and 126 ms for the write graph. Translation built two coverage contexts over the full catalog (105 ms CPU) and then compared the catalogs for dependency changes (50 ms CPU). The write graph compares fresh deployed state with the entire target and can produce writes for differences outside the edited Rule. It cannot be restricted to the edited Rule's NSGs.

## Change

A materialized draft with no Zone, Object or internal-space operations shares its baseline catalog collections. Incremental translation reuses one coverage context only when the engine version matches and the Zone, Address, Service, Service group, internal address space and inventory inputs are the exact same objects. In that case catalog and geometry differences are empty. Rule identity, order and relationship changes still run through dependency analysis. Different or unknown inventory and an unknown engine still build both contexts. The complete fresh deployed-state reads, write graph, crossing checks and output scopes use their existing paths.

The crossing fixture compares the complete artifact from the shared-context path with a separately cloned catalog that forces the existing comparison path. It also adds an unrelated observed NSG and verifies that the same delete write still appears in both plans.

## Results

| Measurement | Baseline | Shared context |
| --- | ---: | ---: |
| Verified persisted artifacts | 20/20 | 20/20 |
| Edit to ready p95 | 10.28 s | 10.17 s |
| PUT p95 | 1.60 s | 1.54 s |
| Timed worker service, median | 683 ms | 648 ms |
| Source load, median | 306 ms | 302 ms |
| Fresh deployed-state query and decode, median wall / CPU | 279 / 164 ms | 288 / 164 ms |
| PostgreSQL deployed-state execution, 20 calls | 5.95 s | 6.68 s |
| Materialization CPU, median | 36 ms | 35 ms |
| Translation context CPU, median | 105 ms | 95 ms |
| Dependency analysis CPU, median | 50 ms | 28 ms |
| Translation CPU, median | 186 ms | 154 ms |
| Complete write graph CPU, median | 126 ms | 115 ms |
| Compute CPU, median | 320 ms | 278 ms |
| API process CPU / peak RSS | 29.99 s / 2.78 GiB | 29.01 s / 2.69 GiB |

Timed service is the sum of source load, materialization, compute and persistence. It excludes claim dispatch and lease renewal. Both waves had zero HTTP errors or timeouts. [Baseline samples](native-preview-service-baseline.csv) and [candidate samples](native-preview-service-candidate.csv) hold timings for all 20 jobs per arm.

One wave per arm showed a 42 ms reduction in median compute CPU and a 35 ms reduction in median timed service. Fresh deployment reads and the full write graph still account for much of the cost. Candidate worker CPU summed to 10.12 seconds across deployed-state decoding, materialization and compute for the wave. Under ideal overlap, those phases alone would need more than five sustained cores to fit within 2 s. That figure excludes additional loading, PUT work and database contention. It does not characterize the performance or memory footprint of a larger worker pool.

The 2 s edit-to-ready target remains unmet. The observed end-to-ready difference was small, so no 200-NSG rerun or capacity change followed.

TypeScript, the web bundle, scoped lint and formatting, Trail build, 60 unit tests, 19 PostgreSQL tests and installer grants passed. The PostgreSQL tests exercised real Preview workers, Revision and lease fencing, scoped Review, Engine transition and pending pinned translations. The disposable clusters shut down and released the Mac lock.
