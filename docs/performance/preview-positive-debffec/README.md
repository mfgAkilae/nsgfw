# Positive policy comparisons on the guarded Preview reader

On the Mac Full Estate, 18 of 20 Preview jobs reused 19,999 equality results each. Median CPU for the Write-Plan's NSG loop fell from 109.89 to 3.09 ms. The observed edit-to-ready p95 fell from 8.001 to 7.004 s (12.5%). Both arms exceeded the 2 s target. This screen establishes a worker CPU saving on the current reader. One wave per arm gives limited evidence for the size of the end-to-end improvement.

The base is `debffecdea04f297189e94a4c0086558c2ec6f40`, including the guarded deployed-state reader and normal Rule PUT. Its direct child `87cee9bb24ea002af37b79a3aca8ea6d0d4a56bc` supplies the candidate. Both builds compute both translation contexts for every job.

## What an equality hit covers

The deployed reader returns the same recursively frozen resource array after a successful guard. Materialization filters resources and keeps their NSG values by identity. The pinned translation reader independently deep-freezes its retained snapshot. Incremental translation replaces affected policies and passes unchanged published NSGs by reference through `versionWriteState`.

Each worker keys its comparison function by both reader roots, using weak keys. An observed NSG may acquire one positive match after the full inbound and outbound rows have compared equal against an original published NSG. Mutable reader results use ordinary comparisons. Imported observations and newly compiled policies always require a full comparison. Replacing either root starts a new generation. The worker holds no list of old generations.

The planner still visits every resource, checks ownership and zone identity, resolves subnet associations, and computes Crossing witnesses, ordering and settle dependencies with current peering facts. Review paths, keys and holds are evaluated for the current revision. Other callers use the original equality operation by default.

## Matched REST screen

The native fixture had 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. Twenty independent Editors each created a Rule affecting one NSG through the authenticated Rule PUT. The client decoded the PUT response, polled the current revision every 75 ms, stopped the timer on the ready summary, and read the persisted artifact. Both arms used the same Apple M3 Max, Node 24.22.2, PostgreSQL 17.11, two production Preview slots and a fresh loopback cluster under the Mac heavy-test lock. Each wave started with cold worker readers.

| Measurement | Base p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Edit to ready, s | 5.485 / 8.001 | 4.983 / 7.004 |
| PUT, s | 1.020 / 1.481 | 1.025 / 1.499 |
| PUT response to ready, s | 4.503 / 6.469 | 4.021 / 5.464 |
| Worker service, ms | 441.93 / 2,191.03 | 332.31 / 2,121.51 |
| Source load, ms | 61.56 / 1,488.90 | 60.70 / 1,435.46 |
| Materialize, thread CPU ms | 29.91 / 284.60 | 31.03 / 286.20 |
| Complete compute, thread CPU ms | 316.51 / 360.90 | 209.95 / 359.31 |
| Both translation contexts, thread CPU ms | 108.17 / 113.43 | 108.34 / 117.50 |
| Dependency analysis, thread CPU ms | 48.41 / 64.21 | 49.04 / 64.62 |
| Complete Write-Plan, thread CPU ms | 120.21 / 139.79 | 12.72 / 129.59 |
| NSG comparison loop, thread CPU ms | 109.89 / 121.05 | 3.09 / 113.76 |
| Persistence, ms | 26.73 / 37.94 | 26.02 / 33.25 |

Quantiles use nearest rank over the 20 Editors, including every miss. Diagnostic hooks in emitted JavaScript measured monotonic elapsed time and `process.threadCpuUsage()` in each worker. Service spans source load through persistence. Compute includes comparison-cache construction on a cold job. Context, dependency and Write-Plan timings are nested in compute. The NSG loop includes construction and traversal of the union of deployed and desired NSG IDs. [Per-job measurements and artifact digests](samples.csv)

Both readers hit on 18 jobs and missed on the same two jobs in each arm. The candidate reused 359,982 of 400,000 comparisons (90.0% rounded). The two cold jobs performed 20,000 full comparisons each and admitted 19,999 matches each. Each warm job still compared the single newly compiled target. The warm loop used 3.05 / 4.56 ms CPU at p50 / p95. The two cold loops used 113.76 and 114.68 ms CPU, with 2.122 and 2.130 s of total worker service. Candidate cold edit-to-ready was 3.440–3.446 s. Warm edit-to-ready was 5.416 / 7.004 s at p50 / p95, including queueing behind earlier jobs.

Each arm completed 20/20 REST artifact checks with zero errors or timeouts. After each measured wave, a separate process called ordinary `loadPreview`, materialized the revision, computed with the default comparator, and compared the complete JSON result and complete persisted summary to PostgreSQL. All 40 matched, including `readBaseVersion` and `reviewEngine` in the summary. The timed fixture has no configured Tool paths. Focused regression tests also check nonempty external ASG selectors, review-key changes, a cross-NSG Crossing with a port witness, unrelated observed drift, mutable import and draft inputs, and replacement of either snapshot. [Same-revision verifier](verify.mjs)

An initial base run completed all 20 client checks at 8.342 s p95. Its summary verifier omitted the two database-added fields. The comparison table uses the repeated base run with the corrected verifier. Geometry remained the largest measured warm compute stage. The screen stopped at one affected NSG.

## Retained memory and external review

A separate single-Editor run on a fresh Full Estate supplied a real persisted revision with a deployment-configured external source ASG selector. The uninstrumented candidate worker produced one review path. The default computation, given the identical deployment path and freshly loaded database inputs, reproduced both the full artifact and its summary. This run is outside the latency comparison. [Selector, revision and artifact digest](retention.json)

With both reader roots and the draft kept alive, one populated comparison generation cost approximately **1.00 MiB per worker**. In a separate Node process the probe varied the number of populated comparison functions over the same reader objects, yielded to a new event-loop turn and forced two collections before each reading. Eight populated generations used 190,601,696 heap bytes. Dropping them reduced usage to 182,201,368 bytes, a difference of 1,050,041 bytes per generation. The final zero-generation reading was 9,800 bytes above the first. This measures the additional weak tables and closures over 20,000 policies per side. Peak worker heap sampled immediately after persistence in the timed waves was 849.67 MiB on the base and 610.90 MiB on the candidate. Those live samples include transient allocations and GC timing.

The probe also held one production factory and its active comparator alive while rotating only the deployed or published root, four times each. All eight previous comparators became unreachable through their weak references after collection. The active comparator remained available. [Memory probe](memory.mjs) · [Raw heap readings](retention.json)

## Run details

Use the one-wave fixture from the [native validation setup](../preview-latency/native-validation.md) with `sizes = [1]`. The measured client records the Change set ID with each Editor sample. The SHA-256 of the common client was `199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668`, and the common estate module was `d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297`.

For each arm, copy `verify.mjs` into its built `apps/server/dist/bench/` directory and run it against the same disposable database before cleanup. Pass the JSON array of deployment Tool paths as the optional final argument when the API is configured with them. Run the memory probe on the candidate after the wave. It uses the same arguments and requires Node's `--expose-gc` switch.

```sh
node apps/server/dist/bench/verify.mjs client.log
node --expose-gc apps/server/dist/bench/memory.mjs client.log deployment-paths.json
```

The uninstrumented candidate passed the TypeScript build, web bundle, changed-source ESLint and Prettier checks, and the focused test typecheck. All 336 unit tests passed. The five PostgreSQL suites covering Preview workers, approvals, engine transitions and both snapshot readers passed all 38 tests with one Vitest worker. Each database stopped and its owning process released the Mac lock.
