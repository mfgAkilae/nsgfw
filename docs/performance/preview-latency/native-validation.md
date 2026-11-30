# Issue 128 catalog validation reuse on 039a

The starting commit is `b8aefeb0e15aa9b812d568044b55e466fa932a15`. The prior Rule Base change removed repeated database loads. This test isolates the next cost on the delivered 039a stack.

## Profile and change

On the first 20-editor baseline wave, Rule validation took a median 208 ms of Node thread CPU per PUT. Fastify response serialization took 24 ms for an approximately 12 MB response. The worker took a median 308 ms to load inputs, 450 ms to materialize the draft, 346 ms to compute the Preview, and 27 ms to persist it. The median gap from PUT response to worker start was 5.32 s, including any remaining debounce. Deployed-state reads took 6.44 s of cumulative PostgreSQL execution across 20 calls. These calls overlap.

The Rule PUT now validates the published catalog once per retained immutable Rule Base and parses only the submitted Rules on subsequent edits with an unchanged catalog. It still runs the original relationship refinement over the normalized catalog and submitted Rules. Invalid historical catalogs, draft Zone or Object changes, and Rule creation from a Flow use the full validator and preserve error details. Authorization, visibility and the workspace response use their existing paths.

The Preview worker reuses the parsed, frozen baseline only for a Rule Base retained by the existing transaction-checked cache and the same internal address space value. When the draft changes only Rules, it parses the candidate Rules and runs the complete relationship refinement against the unchanged normalized catalog. Draft Zone, Object and internal-space changes parse the complete candidate. Rule operations, deployed state, policy and observations are loaded as before.

## Reproduce

Follow the [native 039a harness setup](native-rule-base.md). Use a fresh loopback PostgreSQL cluster per arm, native PostgreSQL 17.11 and Node 24.22.2 on the same arm64 Mac, and the unchanged two Preview worker threads. The fixture has 20,000 Zones, 10,000 Rules and 10,000 Objects. Run the client with its full fixture and 20 concurrent Editors in each of the 1-NSG and 200-NSG cases, in that order. Only the size list and diagnostic logging changed from the earlier one-wave native overlay. The client still calls the normal Rule PUT, polls the current revision and checks the persisted artifact's identity, affected NSGs and allowed destination after the timer stops. Both arms use the same size list, fixture and checks.

Record monotonic timestamps around `validateValues`, and collect `process.threadCpuUsage` immediately around that synchronous call. Mark Fastify's `preSerialization` and `onSend` for PUT responses. Record worker timestamps immediately before and after the source load, materialization, compute and persistence, joining them to client samples by Change set ID. The worker CPU sample covers materialization through persistence. The baseline 200-NSG wave supplied worker traces for 19 of 20 verified samples. SQL totals use the existing delta from `pg_stat_statements`. Quantiles use nearest-rank p95.

## Results

| Metric | 1 NSG baseline | 1 NSG candidate | 200 NSGs baseline | 200 NSGs candidate |
| --- | ---: | ---: | ---: | ---: |
| Verified persisted artifacts | 20/20 | 20/20 | 20/20 | 20/20 |
| Edit to ready p95 | 16.10 s | 9.66 s | 14.51 s | 8.40 s |
| PUT p95 | 7.47 s | 3.62 s | 7.23 s | 3.25 s |
| PUT response to worker start, median | 5.32 s | 3.60 s | 2.86 s | 2.33 s |
| PUT validation thread CPU, median | 208 ms | 7 ms | 204 ms | 7 ms |
| PUT response serialization, median | 24 ms | 23 ms | 24 ms | 23 ms |
| Worker load, median | 308 ms | 275 ms | 271 ms | 279 ms |
| Worker materialization, median | 450 ms | 37 ms | 459 ms | 36 ms |
| Worker compute, median | 346 ms | 314 ms | 396 ms | 363 ms |
| Worker thread CPU, median | 799 ms | 356 ms | 851 ms | 399 ms |
| Deployed-state SQL time, 20 calls | 6.44 s | 5.38 s | 5.23 s | 5.20 s |

No wave had an HTTP error or timed out. Candidate validation measurements cover the submitted-rule validation call. Cold catalog preparation is outside that instrumented call and included in the PUT round trip. Sample-level results are in [baseline CSV](native-validation-baseline.csv) and [candidate CSV](native-validation-candidate.csv).

The 20-editor p95 fell by 40% at 1 NSG and 42% at 200 NSGs. With one wave per arm at each size, these are observed gains. Response serialization remained stable, and post-PUT worker wait remained the longest component. The unchanged 2 s p95 target failed in both sizes, so the 201-NSG boundary and the final acceptance sample were deferred.

The workspace TypeScript build, web bundle, scoped ESLint and Prettier, 68 focused unit tests, 28 local PostgreSQL tests and installer grants passed. The PostgreSQL checks covered rollback and role visibility, the retained invalid historical catalog fallback, Upgrade, co-editors, and engine transition Publication. Both benchmark clusters and the test cluster were stopped and their shared Mac lock released.
