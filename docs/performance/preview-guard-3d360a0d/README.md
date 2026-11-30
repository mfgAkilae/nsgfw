# #128 Preview guard evidence on `3d360a0d`

The Windows Docker Desktop benchmark used local PostgreSQL and a Full Estate of 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. The candidate is `3d360a0def00ee4942071de3205d5db790a45c4b`. The comparison baseline is `cd41f5e21d5c4f520825ca3e2f9243e93f374920`. The evidence records their exact trees and image IDs. Each invocation used the existing Windows Heavy lock and a new isolated internal network and PostgreSQL tmpfs.

[prepare.py](prepare.py) wraps the existing runner and replaces the statement collector on both arms. The published REST/artifact client uses one Wave of 20 Editors and selects the 1-NSG case. Its Requests, timers, polling and persisted-artifact assertions retain their original behavior. The probe uses the existing cold/warm assertions and adds monotonic loader timing and statement snapshots. It ran before either Wave in a separate database, so it did not warm the comparison databases.

PostgreSQL SQL times are deltas of `pg_stat_statements.total_exec_time`. They are cumulative executor times across all connections and calls in the window. SQL rows count returned rows. The Origin/Count checks in the main statements are part of their measured time. The collector does not isolate time or scanned rows for those operators. Separate lock, relation resolution and projection metadata queries are counted as standalone guards. Savepoint utilities include the normalized transaction-control calls reported by PostgreSQL.

## Exact safety-guard probe

The 40,000-row probe passed with the same retained row array on the warm follow-up. It counted one full read and zero standalone signatures cold, then zero full reads and one standalone signature warm. The rows used 125,145,044 estimated retention units before the key under the 128 MiB estimate cap per worker.

| Probe measurement                              |         Cold |         Warm |
| ---------------------------------------------- | -----------: | -----------: |
| Loader wall, including transaction and peering |   462.641 ms |    78.841 ms |
| Full or signature SQL execution                |   277.846 ms |    72.904 ms |
| Full or signature SQL result rows              |       40,000 |            1 |
| Standalone guards, calls / executor time       | 3 / 0.243 ms | 3 / 0.131 ms |
| Savepoint utilities, calls / reported time     | 2 / 0.003 ms | 2 / 0.003 ms |
| Temporary blocks written by the main SQL       |       16,286 |            0 |

The cold materialized load also read 16,267 temporary blocks. The probe cgroup used 2 vCPU and 4 GiB with swap disabled. Its peak was 289,808,384 bytes (276.38 MiB). It used 1.069 CPU seconds with zero throttled periods and zero OOM. The runner exited zero before starting an API container.

## One bounded REST Wave per arm

| Measurement                                             |    Baseline `cd41f5e2` |  Candidate `3d360a0d` |
| ------------------------------------------------------- | ---------------------: | --------------------: |
| Verified persisted artifacts                            |                20 / 20 |               20 / 20 |
| Errors / client deadlines                               |                  0 / 0 |                 0 / 0 |
| Edit-to-ready p50                                       |               15.919 s |              11.567 s |
| Edit-to-ready p95                                       |               23.281 s |              14.963 s |
| PUT p95                                                 |                2.773 s |               2.936 s |
| PUT response-to-ready p95                               |               20.828 s |              11.833 s |
| Wave start through SQL snapshot                         |               24.019 s |              16.589 s |
| Full reads, calls / returned rows / SQL time            | 20 / 800,000 / 8.951 s | 4 / 160,000 / 3.188 s |
| Standalone signatures, calls / returned rows / SQL time |            0 / 0 / 0 s |     16 / 16 / 1.652 s |
| Standalone guards, calls / returned rows / SQL time     |            0 / 0 / 0 s |  60 / 60 / 0.003212 s |
| Savepoint utilities, calls / SQL time                   |                0 / 0 s |       40 / 0.000054 s |
| Full read temp blocks read / written                    |      214,320 / 214,700 |       65,068 / 65,144 |

The Candidate reduced full-read call count by 80% and the observed edit-to-ready p95 by 35.7%. The full, signature and standalone guard SQL together used 4.843 s of cumulative execution, versus 8.951 s for baseline full reads. The PUT p95 was 0.164 s higher. Both arms exited 1 because the original 2 s p95 gate failed. Both returned the expected immutable Preview artifacts for every Editor. The bounded observations do not establish repeatability or acceptance at the SLO.

Each Candidate cold fill wrote 16,286 temp blocks in these observations. The Candidate therefore still paid a materialized-load cost, with lower total result transfer and fewer temp writes for the complete Wave. A separate measurement would be needed to isolate the effect of the materialization choice from input and concurrency differences. The runner starts cleanup as soon as the client exits. Both disposable databases were removed in that cleanup, so this run has no post-Wave EXPLAIN comparison.

The client measures elapsed time through the ready summary and checks the artifact after that timer. Its PUT response-to-ready interval includes queueing and polling. The product and runner provide no timer that isolates worker service within the Wave, so this evidence does not attribute that interval to computation alone.

| Container metric             |     Baseline |    Candidate |
| ---------------------------- | -----------: | -----------: |
| API cgroup peak              | 1,888.05 MiB | 1,593.17 MiB |
| API Node max RSS             | 1,879.07 MiB | 1,594.57 MiB |
| API CPU seconds              |     43.718 s |     31.334 s |
| API throttled periods        |    151 / 318 |     87 / 236 |
| API throttled seconds        |     16.999 s |     10.189 s |
| PostgreSQL cgroup peak       |   782.73 MiB |   861.50 MiB |
| PostgreSQL CPU seconds       |    116.943 s |    101.939 s |
| PostgreSQL throttled periods |  121 / 1,119 |   72 / 1,023 |
| PostgreSQL throttled seconds |     36.965 s |     21.781 s |

The API and PostgreSQL cgroups had 2 vCPU and 4 GiB caps and zero swap. Memory and CPU counters cover the container lifetimes. PostgreSQL includes migration and Seed. API Node max RSS includes its worker threads. Both arms had zero OOM events across all roles.

The baseline and Candidate used byte-identical generated clients and the same PostgreSQL image. C: stayed above 35.47 GiB during both Waves. Container, network and named-volume checks found no remaining test resources. The Windows Heavy lock could be reacquired and released after all runs. Exact image IDs, caps, sample records, SQL deltas, headroom and hashes of the raw logs are in [evidence.json](evidence.json).

## Reproduce

Use an unused destination on E:, the exact local images recorded in the evidence, and the established Windows Heavy slot.

```powershell
python docs/performance/preview-guard-3d360a0d/prepare.py E:/guard-probe probe
python E:/guard-probe/run.py full sha256:<verified-candidate-image-id>
python docs/performance/preview-guard-3d360a0d/prepare.py E:/guard-baseline wave
python E:/guard-baseline/run.py full sha256:<verified-baseline-image-id>
python docs/performance/preview-guard-3d360a0d/prepare.py E:/guard-candidate wave
python E:/guard-candidate/run.py full sha256:<verified-candidate-image-id>
```

## Cold-fill SQL plan

On a fresh Full Estate, the probe captured the production cold-fill SELECT and its bound parameters from `3d360a0d`. In the same repeatable-read transaction it compared that statement with the `NOT MATERIALIZED` form used by `9c3105c7`. Both returned 40,000 ordered rows with identical SHA-256 digests over all returned fields, including tuple identities. PostgreSQL 17.10 used its normal 4 MiB `work_mem`. Each plan had one warm-up. Four measured pairs alternated which plan ran first. [Probe](cold-fill-plan.mjs) · [Per-run results](cold-fill-plan.json)

| Cold-fill metric                           | Materialized |    Inlined |
| ------------------------------------------ | -----------: | ---------: |
| Median SQL execution time across four runs |   129.176 ms | 113.138 ms |
| Temp blocks read per run                   |       16,267 |     10,854 |
| Temp blocks written per run                |       16,286 |     10,873 |
| Shared blocks read per run                 |       12,057 |     18,085 |

Inlining lets PostgreSQL project just the fields needed by the count. Both CTE scans disappeared. Each execution saved 42.3 MiB of temp writes at the cost of an additional scan. Both plans still used an external merge sort with 43,440 KiB of disk space. This experiment measures the cold SQL statement. The editor Wave above used the original materialized statement. [PostgreSQL 17 CTE materialization](https://www.postgresql.org/docs/17/queries-with.html#QUERIES-WITH-CTE-MATERIALIZATION)

To repeat the SQL-only probe, use a fresh benchmark directory and the same verified image. The harness seeds PostgreSQL and runs the probe without starting the API or any editors.

```powershell
python docs/performance/preview-windows-cd41f5e2/prepare.py E:/guard-cold-plan --warm-only
Copy-Item docs/performance/preview-guard-3d360a0d/cold-fill-plan.mjs E:/guard-cold-plan/harness/apps/server/bench/warm-follow-up.mjs -Force
python E:/guard-cold-plan/run.py full sha256:cdf8f568ca9d221698189af008b8f0f623cc421050b78c9e7aa44065784208e1
```
