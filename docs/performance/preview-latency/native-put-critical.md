# Issue 128 Rule PUT audit scope geometry

The starting commit is `ba8f2b23b0d0d67c5b91f8db53558d7d5106f354`. This slice leaves the Preview pool on that shipping baseline. It uses the [native validation harness](native-validation.md) and the same 20 concurrent Editors, one affected NSG and full fixture of 20,000 Zones, 10,000 Rules and 10,000 Objects. Each arm used a fresh loopback PostgreSQL 17.11 cluster and Node 24.22.2 on the same arm64 Mac. The API kept its four-write admission and two Preview slots. The client used the existing Rule PUT, current revision polling and persisted artifact assertions.

## Profile

The diagnostic API opens an async-local context at Rule PUT receipt. Add monotonic timestamps around admission, transaction acquisition and commit, audit append and stdout delivery, fresh inventory load, workspace projection, Fastify serialization and response write. Use `process.threadCpuUsage()` around synchronous Rule planning and audit scope resolution. On the candidate also time the retained geometry lookup and construction, which occur in the inventory phase. Add Kysely's query log durations to the per-request trace and collect the existing PostgreSQL statement deltas. Driver durations include callbacks delayed by other JavaScript work. They overlap across requests and cannot be interpreted as server SQL time. The client reports the elapsed time through receipt and JSON decoding of the PUT body. Quantiles use nearest-rank p95.

Admission was the longest elapsed part of the baseline PUT. Holding the slot while rebuilding audit scope geometry consumed about 101 ms of synchronous thread CPU per edit. Projection took 6 ms and serialization 25 ms at the median for the 12 MB response. Audit stdout delivery took a median 47 ms. Rule planning used about 8 ms of thread CPU.

## Change

An ordinary Rule edit with an unchanged draft catalog can reuse the geometry already derived for its frozen, retained Rule Base. The API still reads pinned inventory in the current transaction, compares its exact JSON contents, and discards the derived geometry when those facts change. One resolver is retained per retained Rule Base. Inventory above the key budget and mutable draft catalog operations use the existing uncached path. The resolver calculates scopes for the submitted Rules on each request and does not retain per-address coverage sets across edits.

The edit authorization, membership and view projection run on their original paths. Audit records still append in the transaction and stdout delivery is still awaited in order after COMMIT. No response fields, database privileges or admission behavior changed.

## Results

After the 1-NSG PUT improved, the 200-NSG comparison used fresh databases cloned from the same seeded fixture in one disposable native cluster. Each arm ran sequentially with a fresh API process. The only client change was the selected size. The PostgreSQL statement collector filtered by database ID for this pair.

| Measurement | 1 NSG baseline | 1 NSG candidate | 200 NSGs baseline | 200 NSGs candidate |
| --- | ---: | ---: | ---: | ---: |
| Verified persisted artifacts | 20/20 | 20/20 | 20/20 | 20/20 |
| Edit to ready p95 | 9.77 s | 11.68 s | 14.33 s | 13.32 s |
| PUT p95 | 3.56 s | 1.60 s | 3.60 s | 1.65 s |
| Admission wait, p95 | 2.73 s | 1.14 s | 2.72 s | 1.22 s |
| Transaction through observed COMMIT, median | 578 ms | 215 ms | 601 ms | 221 ms |
| Measured Kysely calls per PUT, median | 30 | 30 | 30 | 30 |
| Measured driver time per PUT, median | 493 ms | 178 ms | 485 ms | 184 ms |
| Audit scope CPU, median | 101 ms | 0.80 ms | 98 ms | 1.33 ms |
| Audit append, median | 57 ms | 11 ms | 114 ms | 14 ms |
| Audit stdout tail, median | 47 ms | 21 ms | 39 ms | 15 ms |
| Workspace projection, median | 5.54 ms | 5.29 ms | 5.47 ms | 5.46 ms |
| Serialization, median | 25 ms | 25 ms | 25 ms | 25 ms |
| Response write, p95 | 303 ms | 146 ms | 246 ms | 112 ms |

The candidates added a median 0.01 ms of CPU for geometry lookup or preparation. The largest cold construction in each wave was about 95 ms. The response body was approximately 12 MB in all arms. The emitted audit scope arrays matched per Editor across both pairs. No HTTP errors or timeouts occurred. Sample-level traces are in the [1-NSG baseline](native-put-critical-base.csv), [1-NSG candidate](native-put-critical-candidate.csv), [200-NSG baseline](native-put-critical-200-a.csv) and [200-NSG candidate](native-put-critical-200-b.csv).

PUT p95 improved by about 55% at both sizes with one wave per arm. The result shows less time holding and waiting for a write slot. PostgreSQL calls, authorization work and response payload remain in the path. The benchmark did not show a consistent end-to-ready gain. Both sizes remain well above the 2 s edit-to-ready target, so no full acceptance run was started.

TypeScript, the web bundle, scoped lint and formatting, 31 unit tests, 30 PostgreSQL tests and installer grants passed. The database suite covers the audit chain and stdout recovery, co-editor publication, scoped access changes, Recovery, Preview fencing and the resolver's fresh inventory and old-grant fallback. Each disposable PostgreSQL lane shut down and released its Mac lock.
