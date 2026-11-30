# Job-local placement context on the guarded Preview worker

Keep this candidate on scratch. Preparing the placement context once per Rule-only job reduced dependency analysis from 51.2 to 36.0 ms median thread CPU. Median complete compute CPU rose from 207.6 to 231.8 ms. The original client's edit-to-ready p95 rose from 7.770 to 29.760 s against a 2 s target. All 20 candidate Editors took longer end to end. This was one sequential pair with different cold-read and timeout behavior.

## Implementation and earlier trials

Arm A used `6556521003c7971b9a94f6fdc4d13468b20a407e`, including 039b and the positive NSG comparator. Arm B used the product code in its direct child `803fcbc49117490e565ffd1da6b574ab54b071db`.

Materialization preserves catalog references when the revision has no Zone, Object or internal-address-space operations. It replays the complete Rule operation log and validates all candidate Rules. Incremental translation shares the context when the engine stamp, inventory object and all five catalog inputs agree by identity. That proof also rules out Zone, inventory and catalog dependency changes for this invocation. Rule content, moves, layout and order still go through dependency analysis. Coverage, its spatial indexes and resolved selectors live within the translation call. The existing worker still computes the complete write graph against the observed estate.

The earlier job-local trial `2c77ee04` used base `69868fd8`. It measured 105 to 95 ms median context CPU and 10.28 to 10.17 s E2E p95. The separate `a139d23c` implementation and `bbdcfd95` evidence on `c90e8abd` retained geometry across jobs and reported 18 warm geometry hits. Reconstructing the Windows merge of `1da9b876` and `bbdcfd95` produced the recorded tree `afccb3c71d3e1ba4e2a7c073f3cfe2a2efe3ef2b`. That tree used the worker-local weak maps. Its Windows evidence commit `fc9d482c` reported 18 SQL timeouts and 75.119 s E2E p95. The current 039b base has External ASG coverage and the guarded reader/comparator, and still built two placement contexts for each measured job in Arm A.

## Matched 1-NSG REST waves

Each arm started a fresh loopback PostgreSQL 17.11 cluster and API on the same Apple M3 Max, arm64, 14 logical CPUs, 36 GiB, Node 24.22.2. The Mac heavy-test lock covered both arms. Each used the two production Preview slots and a freshly seeded estate of 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. Twenty independent Editors each submitted one Rule PUT affecting one NSG.

| Measurement | Base p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Edit to ready, s | 6.091 / 7.770 | 23.804 / 29.760 |
| Rule PUT, s | 0.998 / 1.481 | 2.648 / 5.813 |
| Last due time to successful claim, s | 4.418 / 5.742 | 20.264 / 21.693 |
| Worker service elapsed, ms | 330.7 / 2,061.5 | 465.2 / 6,857.0 |
| Worker service thread CPU, ms | 251.1 / 1,432.7 | 285.9 / 1,941.9 |
| Complete compute thread CPU, ms | 207.6 / 353.0 | 231.8 / 437.7 |
| Placement context thread CPU, ms | 104.1 / 120.1 | 118.0 / 144.2 |
| Dependency analysis thread CPU, ms | 51.2 / 61.6 | 36.0 / 53.7 |

Client quantiles use all 20 Editors in each arm. Queue and worker quantiles use 20 final traces in A and 18 in B. The trace is appended after persistence. Candidate Editors 5 and 11 had persisted results and completed REST checks, with no final worker trace. Their CPU, queue interval and reader/comparator outcomes are unknown. The diagnostic log write is synchronous and precedes the worker’s completion message in both arms. Its effect on slot timing was unmeasured. Blank cells identify them in the [per-Editor samples](samples.csv). Quantiles use nearest rank. Queue duration starts at the last database due time, so earlier attempts after a release fall outside it. E2E includes all attempts and polling.

| Wave counter | Base | Candidate |
| --- | ---: | ---: |
| Matching persisted full artifacts and summaries | 20 / 20 | 20 / 20 |
| REST errors / client timeouts | 0 / 0 | 0 / 0 |
| Context builds on jobs with traces | 40 in 20 | 18 in 18 |
| Observed deployed / pinned / comparator cold jobs | 3 / 3 / 3 | 5 / 5 / 5 |
| Observed deployed / pinned / comparator warm jobs | 17 / 17 / 17 | 13 / 13 / 13 |
| Completed SQL reads, full deployed / pinned translation | 3 / 3 | 6 / 6 |
| PostgreSQL statement timeouts | 0 | 3 |
| API process peak RSS, MiB | 2,520.4 | 2,025.5 |
| API process CPU, s | 27.10 | 50.70 |

For the same 18 Editors with traces on both sides, dependency CPU summed to 957 ms in A and 649 ms in B. Context CPU rose from 1,883 to 2,160 ms, complete compute CPU from 4,046 to 5,033 ms and service CPU from 6,847 to 13,071 ms. Dependency CPU fell for 17 of the 18. Complete compute CPU fell for three. Service CPU spans worker entry through persistence, including loading and renew. CPU from unsuccessful attempts is absent from the final worker traces. Process counters include the API, its workers and post-wave REST artifact reads.

The three canceled candidate statements were pinned translation reads. The six completed pinned reads took 6.72 s cumulative SQL execution in B, compared with 1.50 s across three in A. The Rule PUT p95 also increased. These differences limit causal attribution of the E2E regression. The measurements establish neither a net compute saving nor an SLO improvement. The screen ended at one NSG. [Client, SQL and process records](waves.json)

## Correctness and reproduction

Both arms used the [original client procedure](../preview-positive-debffec/README.md) from the exact base. Client SHA-256 was `199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668` and estate module SHA-256 was `d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297`. After building, apply `python3 instrument.py ARM_ROOT EMPTY_BACKUP_DIR` separately to the emitted JavaScript in each isolated arm. Set `WORKER_LOG` to a fresh absolute file for the running arm. The overlay measures thread CPU and elapsed time, counts actual context builds and reader hits, and returns a diagnostic due-time interval in the existing claim statement. Restore the backup files to their paths in the arm after its client exits.

After each wave, a separate Node process ran the **uninstrumented Arm A** [verifier](../preview-positive-debffec/verify.mjs) against the measured arm's still-running database. It loaded the exact set and revision using fresh readers, computed the complete artifact, and compared it and the complete summary including the database-added base Version and review engine. All 40 comparisons passed.

The REST/PostgreSQL tests also compare stored results and summaries with fresh reads, an independently parsed candidate catalog and the ordinary comparator. During the gate, a separate uninstrumented Arm A process checked each selected revision before the fixture could publish or discard it. The [six recorded comparisons](revisions.json) cover an External ASG catalog addition with a pin, a membership Adopt, a current-engine Rule edit using that ASG, a Rule reorder, a current-engine Rule-only edit with an outstanding SSH Crossing plus an unrelated NSG delete, and a Service edit with unchanged inventory.

The workspace build, bundle, ESLint, formatting, licenses and scoped test typecheck passed. Vitest ran with one worker. All 353 unit tests passed. Four selected REST/PostgreSQL scenarios passed, plus 29 tests across the Preview, engine-transition, ASG-upgrade, pinned-translation and deployed-reader suites. One opt-in previous-binary test was skipped. The final current-engine Crossing and Service-edit fixture passed its focused rerun. Both benchmark clusters and the test clusters shut down.
