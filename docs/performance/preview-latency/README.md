# Issue 128 pinned Preview translation

The starting commit is `0539c1055071d9fe4bdcfc30b9533ce1c45be4d3`. In the prior successful concurrency wave, pg_stat_statements recorded 20 large pinned translation reads (10.016 s cumulative SQL execution), 40 broad Rule Base reads (8.042 s) and 20 reads of deployed state (5.781 s). Calls overlap across clients. Those totals identify repeated work and do not decompose wall-clock latency.

The previous loader decoded the complete stored translation for every draft, even when all drafts asked for the same published Version. The Preview worker now retains at most one modern pinned translation for a minute. The size check charges each JSON value and its string content against a 128 MiB estimated retention budget. The key binds the entry to the worker's DB, current database/schema/role, Tenant, Instance, PostgreSQL start and fact table storage identities, restore markers, and Version commit identity. The query resolves identity and permissions inside the same repeatable-read transaction as the draft. Older grants and Legacy Versions retain the existing query paths. Active or pending Recovery prevents reuse. The worker still reads draft state, latest observations, deployed state and policy from the database each time. Commit, direct Peer and scoped REST read paths keep their existing readers. This assumes ordinary Publication's immutable facts at a pinned Version. The cache is process-local and expires, and no cache persists across a worker restart.

## Reproduce

Use the [original Windows runner](https://github.com/mfgAkilae/nsgfw/tree/d62d5302/docs/performance/windows-128) and the [one-wave client and diagnostic API](../preview-pool-repro/README.md). Overlay this directory's `statements.mjs` so low-ranked translation SELECTs are recorded. Both runs use the local Windows Docker Desktop Linux Engine, 20,000 Zones, 10,000 Rules and 10,000 Objects, one wave of 20 independent Editors, one affected NSG, and the original artifact assertions. The limits remain 2 CPUs each for API, client, seed and PostgreSQL per phase, with respective cgroup memory caps of 4, 3, 6 and 4 GiB. PostgreSQL data is on a 2 GiB tmpfs. Each process starts cold with its own disposable database and network.

## Measurements

| One 20-editor wave | Baseline | Cached worker |
| --- | ---: | ---: |
| Verified Preview artifacts | 20 / 20 | 20 / 20 |
| HTTP errors / deadline failures | 0 / 0 | 0 / 0 |
| p50 edit to ready | 22.472 s | 21.894 s |
| p95 edit to ready | 34.153 s | 29.681 s |
| Modern pinned translation calls | 20 | 2 |
| Modern pinned translation SQL time | 12.068 s | 1.922 s |
| Rule Base calls / cumulative SQL time | 40 / 9.847 s | 40 / 11.881 s |
| Deployed state calls / cumulative SQL time | 20 / 7.198 s | 20 / 6.830 s |
| API cgroup peak memory | 2,246,574,080 bytes | 2,274,549,760 bytes |
| API cgroup CPU time | 66.81 s | 62.30 s |
| DB cgroup CPU time, including seeding | 117.40 s | 105.74 s |

The cache identity SELECT ran 20 times and totaled 1 ms in the candidate wave. Both runs reported zero OOM events. The exact per-sample results and PostgreSQL statement deltas are in the [baseline client log](baseline/client.log) and [candidate client log](candidate/client.log). The original 2 s p95 target remains unmet. The one-wave comparison verifies removal of repeated SQL work. It is too small to estimate the repeatability of the wall-clock difference. The measured path still rereads the Rule Base and observed deployed state and performs per-draft Preview computation. A second Full Estate benchmark was deferred because the focused case still missed its latency target by a wide margin.

## Checks

The candidate image completed the normal build. The installed DB suites covered compatibility grants, cache partitioning and fallback, historical Versions, fact-table rewrite, repeatable Preview computation, Rule access, Rebase and scope. PostgreSQL passed 34 tests across five files. The Rule admission shutdown test also passed. Scoped ESLint and Prettier checks passed. See the [test summary](checks.txt).
