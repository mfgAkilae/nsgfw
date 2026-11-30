# Published placement geometry in the Preview worker

The normal REST worker used 191 ms median thread CPU for translation on the #194 base. Building the two placement contexts accounted for 107 ms. Comparing dependencies took another 54 ms. The complete write graph took 124 ms. A single published geometry per warm worker reduced translation to 52 ms and total compute from 323 to 181 ms. All 20 Editors used less compute CPU. The native edit-to-ready p95 was still 9.94 s against the 2 s project target.

## Implementation

The fixture already has a pinned translation. The worker reads it from the existing Version reader. Each edit therefore starts from stored NSGs, usage, placements and pinned inventory. Scratch commit `2c77ee044cb2cda3b7716f90bfebe6eacf2b4fb2` shared catalog work within one translation. Scratch commit `ba5a28f14e3b6c65af7f1caea5927be928ff4368` reused successful write-plan comparisons between retained deployed and published policy objects. On #194 every job reads fresh deployed objects. That comparison cache would have no cross-job hits here.

A draft without Zone, Object or internal-address-space operations now shares the published catalog arrays. Both sides use one placement context only when the stamped engine matches and catalog and inventory identities agree. The worker can also reuse coverage from an earlier job when both the deeply frozen, parsed Published Base and the deeply frozen, pinned translation returned by this worker's readers are the same objects. A nested weak map ties the geometry to both reader lifetimes. Coverage retains the published geometry and its lazy spatial indexes. Rule destinations, placement targets and membership calculations for edited selectors belong to the current job.

Rule comparison, order and move handling still run per draft. The worker checks current grants, recovery and Version identity through its existing readers, loads deployed rows and observed VNets for each revision, builds the complete write graph, and persists under the ordinary lease and revision fence. Other catalogs, inventory changes and engine transitions take the corresponding existing translation paths.

## Native full-estate comparison

Arm A ran `c90e8abdda9a7bc8c91b9c3ccf49eb2a7dc3b1e4`. Arm B ran `a139d23cfd3c51bbd25951e56863e629dfea6a54`. Each used one fresh loopback PostgreSQL 17.11 cluster, Node 24.22.2, a fresh API process with the two standard Preview threads, and the same 14-logical-CPU, 36 GiB arm64 Mac. The runs held the shared Mac heavy lock consecutively. Each independently seeded the full fixture of 20,000 Zones, 10,000 Rules and 10,000 Objects.

The native overlay used the existing REST fixture and acceptance client from harness `6c92c41e2fc41b6e1ece233977fef5ba1d25bac6`, one wave of 20 concurrent independent Editors with instance scope and one affected NSG per edit. The timer starts at Rule PUT and stops at the ready response on the current revision. The client fetches each persisted artifact and checks the affected resources and resulting policy after the entire wave. The benchmark used the normal server and worker entry points. See the [native fixture procedure](native-validation.md).

| Measurement                                    |           Arm A |           Arm B |
| ---------------------------------------------- | --------------: | --------------: |
| Placement contexts, median / p95 CPU (ms)      |       107 / 116 |       1.24 / 97 |
| Dependencies, median CPU (ms)                  |              54 |              20 |
| Translation, median / p95 CPU (ms)             |       191 / 229 |        52 / 166 |
| Complete write graph, median CPU (ms)          |             124 |             121 |
| Complete worker compute, median / p95 CPU (ms) |       323 / 367 |       181 / 303 |
| Worker source load, median elapsed (ms)        |             334 |             438 |
| Worker start through persistence, median (ms)  | 728 (17 traces) | 684 (20 traces) |
| Rule PUT p95 (s)                               |            1.63 |            1.59 |
| End-to-end ready p95 (s)                       |           11.58 |            9.94 |
| API process CPU (s)                            |           34.09 |           27.32 |
| API process peak RSS (GiB)                     |           2.515 |           3.018 |
| Full deployed SELECTs / cumulative SQL (s)     |       20 / 7.01 |       20 / 7.26 |
| Persisted artifacts equal to reference         |           20/20 |           20/20 |

Monotonic timestamps and Node thread CPU counters bracket each worker stage. All 40 jobs supplied compute and translation traces. Three baseline jobs completed their writes without recording the final post-persistence timestamp. Their artifacts and earlier timings are included. API CPU and peak RSS include both worker threads, startup, the HTTP wave and post-wave REST verification. An independent reference process ran after API shutdown. Quantiles use nearest-rank p95.

The candidate recorded 18 geometry hits and two cold builds. Median context CPU among hits was 1.22 ms. Matching by Editor, all 20 translations improved, and median paired compute savings were 140 ms. The 1.65 s reduction in observed REST p95 includes queueing and database variation. The existing pinned translation and broad Rule Base queries each ran four times in A and twice in B. The E2E percentage describes these two waves. Peak RSS increased by 515 MiB across the whole API process. The share attributable to retained geometry is unknown.

## Artifact equality

For every sample, a separate process using Arm A's database materializer and engine loaded the same set ID and revision from the arm's database. It serialized the reference output to JSON and compared the entire value with the persisted `change_set_preview.result` using strict deep equality. This includes each draft's own review key, all edits, scope, usage, graph steps and Crossing witnesses. Both arms reported zero HTTP errors and timeouts. Independent clusters assign different set IDs and review keys, so the artifact hashes identify each sample within its arm.

The engine regression also exercises a second Editor with warm geometry, an unrelated deployed NSG that requires a delete, and a Crossing whose two writes must be ordered. It compares complete artifacts to a separately cloned catalog that forces independent contexts. It replaces each published reader value in turn and changes candidate inventory to verify fresh geometry.

Per-Editor timings, set IDs, persisted artifact hashes and geometry hits are in the [Arm A CSV](native-published-geometry-a.csv) and [Arm B CSV](native-published-geometry-b.csv). The [native run records](native-published-geometry-run.ndjson) include the original SQL deltas, SLO outcomes and process counters. Both arms failed the 2 s SLO. At 9.94 s for a single affected NSG and with the higher RSS, the investigation stopped before the 200/201-NSG cases and the 300-sample gate.

## Local checks

The workspace TypeScript build, web bundle, ESLint, format and license checks passed on the production emit. Vitest ran with one worker under the Mac heavy lock. The unit suite passed 331 tests in 43 files. The default PostgreSQL suite passed 330 tests in 37 files, including real Preview workers, scope projections, superseded revisions, lease recovery, engine transitions and pinned readers. Six opt-in tests for earlier release binaries were skipped across the database suite. The split-role installer SQL passed in a separate freshly migrated database. After tightening the regression fixture's engine and placement assertions, its scoped TypeScript, lint and format checks and all 13 write-plan unit tests passed. Both benchmark clusters and the test cluster shut down and released the lock.
