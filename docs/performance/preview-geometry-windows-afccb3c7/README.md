# Windows Full-Estate sizing of published Preview geometry

**Hold integration under the current production caps.** The candidate matched the independent full-result reference for all 24 revisions and kept 2.58 GiB free below the API cap even through the retention probe. Its 20-Editor wave took 75.119 s at p95, against 24.675 s on the base and a 2 s target. The candidate database recorded 18 statement timeouts and the workers claimed 20 successful edits 38 times. No client timed out. The reason for the different timeout rates remains open.

## Paired REST waves

Each arm used one cold API process, two standard worker slots and one wave of 20 independent instance-scoped Rule Editors changing one NSG each. Each fresh PostgreSQL fixture held 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. Both the API and PostgreSQL had independent cgroup v2 limits of 2 vCPU and 4 GiB with zero swap. The internal Docker network served the existing REST fixture on Windows Docker Desktop. The external provider was offline throughout.

| Observed outcome | Base A | Geometry B |
| --- | ---: | ---: |
| Wave on 2026-11-30, UTC, start through SQL snapshot | 04:41:24–04:41:49 | 04:49:37–04:50:53 |
| Persisted REST artifacts / independent full matches | 20/20 | 20/20 |
| Client errors / deadlines | 0 / 0 | 0 / 0 |
| Edit-to-ready p50 / p95 | 21.273 / 24.675 s | 66.944 / 75.119 s |
| Rule PUT p50 / p95 | 2.236 / 4.362 s | 4.728 / 8.307 s |
| PUT response to ready p50 / p95 | 19.147 / 20.488 s | 61.250 / 72.557 s |
| Claimed rows / released rows / persisted results | 20 / 0 / 20 | 38 / 18 / 20 |
| Database statement timeouts | 0 | 18 |
| Completed full deployed reads / signature reads | 5 / 15 | 11 / 9 |
| Full deployed rows returned / cumulative executor time | 200,000 / 4.403 s | 440,000 / 10.148 s |
| Signature rows returned / cumulative executor time | 15 / 2.316 s | 9 / 1.334 s |
| Completed pinned translation reads | 5 | 11 |

The candidate PostgreSQL log attributes 17 canceled statements to the pinned translation query and one to the full deployed query. The API runtime sets a 3 s SQL statement timeout. The completed-query counts come from wave deltas in `pg_stat_statements`. The canceled queries appear in the server log. The 18 release updates that matched a request row establish retries despite eventual REST success.

### Worker instrumentation

A benchmark-only Node preload instruments the compiled pool and worker paths in both images. It adds a timestamp difference to the existing claim statement, reads monotonic wall and thread CPU counters, and emits one trace after successful persistence. In B it records the outcome of the actual retained geometry lookup. The images contain the original product emit.

| Instrumented wave metric | A, 17 final traces | B, 11 final traces |
| --- | ---: | ---: |
| Last due time to successful claim, p50 / p95 | 18.766 / 20.190 s | 21.265 / 24.116 s |
| Worker start through persistence, p50 / p95 | 0.877 / 6.031 s | 1.274 / 10.187 s |
| Current thread CPU in that interval, p50 / p95 | 0.630 / 2.927 s | 0.431 / 4.890 s |
| Published geometry lookup among final traces | feature absent | 6 hits / 5 builds |

Three A and nine B persisted wave artifacts have no final worker trace. Their REST latencies and references are present. Their worker duration and B geometry outcomes are unknown. A released request receives a new due time, so the last due-to-claim measurement excludes its previous attempts. The REST interval includes queueing, retries and polling. All quantiles use nearest rank.

## API memory and CPU

| From cold API startup | A | B |
| --- | ---: | ---: |
| cgroup peak through wave and REST artifact checks | 1,953.27 MiB | 1,354.47 MiB |
| Process peak RSS through that point | 1,947.47 MiB | 1,360.84 MiB |
| cgroup CPU through that point | 48.146 s | 111.099 s |
| Throttled periods / periods through that point | 158 / 346 | 308 / 921 |
| Throttled time through that point | 18.382 s | 40.265 s |
| cgroup peak including four subsequent probes | 1,953.27 MiB | 1,451.54 MiB |
| API process lifetime peak RSS | 1,947.47 MiB | 1,458.93 MiB |
| CPU / throttled time through last probe | 71.228 / 19.636 s | 127.291 / 41.012 s |
| Memory max events / OOM / OOM kills | 0 / 0 / 0 | 0 / 0 / 0 |

CPU counters include API startup, Editor workspace preparation and post-wave REST verification. cgroup snapshots include the runner's lightweight sampling commands. The maximum and event files plus Docker OOM status showed sufficient headroom. The lower B peak occurred alongside more cold reads, retries and worker turnover. This run cannot assign a retained byte cost or saving to geometry alone.

PostgreSQL also experienced CPU throttling. The nearest samples bracketing the client window covered 04:41:20–04:41:53 UTC for A and 04:49:31–04:50:57 UTC for B. They recorded 42.299 and 135.014 CPU seconds, and 167/321 and 581/855 throttled periods respectively. Throttled time accumulated across runnable work was 58.783 and 420.238 s. Whole-database cgroup peaks were 872.61 and 781.83 MiB, including seed and reference work.

The Windows Heavy lock serialized both arms after the separate PUT lane. Other processes shared the physical host. Main reported native TSC, Vite and ESLint for #198 and #190 near A. The runner sampled free physical memory, VM memory and disk space. Minimum Windows free memory was 103.44 GiB in A and 103.15 GiB in B. Minimum VM available memory was 104.53 and 103.48 GiB. Physical host CPU utilization and exact overlap of the native commands were unrecorded. These two waves establish the observed retry and latency outcomes on the measured trees. They cannot establish repeatability or isolate a CPU cause.

## Retention through Version and TTL changes

Four sequential one-Editor REST requests followed each wave in the same API process. A disposable fixture transaction closed the V1 drafts and created a V2 commit stamp over the same versioned facts. After the V2 request the runner waited at least 65 seconds for the 60 s reader timers to expire. It then submitted two sequential V2 edits. All eight probe artifacts matched the independent reference.

| Observation | A current cgroup MiB | B current cgroup MiB | B geometry |
| --- | ---: | ---: | --- |
| V1 follow-up | 1,751.71 | 1,226.14 | build |
| New V2 | 1,531.79 | 1,393.71 | build |
| Idle over TTL | 800.60 | 1,392.73 | idle |
| First V2 job after TTL | 1,221.84 | 1,403.19 | build |
| Immediate warm V2 job | 950.96 | 1,408.27 | hit |

All four B traces came from worker thread 14. The version change and first post-TTL job both rebuilt geometry. The following V2 job reused it. B's cgroup current fell by only 0.98 MiB during the idle interval. No forced GC or heap snapshots ran. The observed invalidation establishes lookup behavior. Allocator reclamation and long-term steady-state growth remain unquantified.

## Provenance and verification

- A used `1da9b876154a27f01db12123e08e5604b0c19fe2`, tree `3fd7670bc0ebc1c1360d6556366211b7cedb6636`. B used the local merge of A with `bbdcfd95b0a70936986c54c81d81a493e9865b5b`, tree `afccb3c71d3e1ba4e2a7c073f3cfe2a2efe3ef2b`. Both Docker source contexts matched every file of their Git archives. An offline build used the local dependency layout with a matching lockfile, fresh source and build outputs.
- Both arms used the same PostgreSQL image and byte-identical mounted harness modules. The existing `6c92c41e` client ran its ordinary 20-Editor, single-NSG REST wave. The adapter added set ID and revision to the results. Ready-summary timing stopped before any artifact read. Both clients exited 1 on the 2 s SLO.
- Each arm ran its reference in an independent, uninstrumented A-image process. It pinned a repeatable-read V1 snapshot before V2 closed the drafts and did all materialization and translation after API shutdown. It loaded V2 in a fresh transaction. Each complete persisted JSON result passed deep equality and canonical SHA-256 comparison against a separately computed A result for that set and revision. The evidence includes both digests for all 48 results.
- The runner removed every test container and both internal networks. The two temporary runtime image tags were removed. The Heavy lock was reacquired and released after both runs.

The raw measurements, SQL error timestamps, worker trace gaps, fixture counts, image IDs, cgroup counters and log hashes are in [evidence.json](evidence.json).

To reproduce on the Windows benchmark host, choose an empty scratch directory on E:, wait for the Windows Heavy slot and use the existing offline Docker images recorded in the evidence. Run the following from the repository root.

```powershell
$bench = "docs/performance/preview-geometry-windows-afccb3c7"
$scratch = "E:/geometry-sizing-reproduction"
New-Item -ItemType Directory $scratch
python "$bench/prepare.py" "$scratch/arm-A"
python "$bench/prepare.py" "$scratch/arm-B"
& "$bench/gates.ps1" "$scratch/build-gates.json"
python "$bench/build.py" $scratch
& "$bench/measure.ps1" $scratch
python "$bench/collect.py" $scratch "$scratch/evidence.json"
```
