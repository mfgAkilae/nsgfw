# Issue 247 Deployment view of thousands of member writes

`deploymentDetail` (`packages/db/src/deployment-views.ts`) reads the Deployment view: every write of one Deployment with its dependencies, the waits that hold it, the writes of other Environments that wait for it and its attempts. The API reads it on the runtime pool, which sets `statement_timeout` to 3 s and `query_timeout` to 4 s (`openDatabase`).

## Benchmark

`packages/db/test/deployment-view.perf.test.ts` runs in the `perf` Vitest project, which exists only with `NSGFW_BENCH=1`. For each size in `NSGFW_BENCH_SIDES` it migrates a fresh schema and seeds a member-step barrier in Environment *peer* with that many network interface writes after it (Settle time 60 s) and as many writes before it in Environment *own* (`packages/db/test/barrier-view-seed.ts`):

| Scenario | Barrier | Writes before it |
| --- | --- | --- |
| waiting | pending | pending |
| held | confirmed, held again by Drift on the first network interface before it | confirmed |

Each scenario runs once with `analyze` after seeding (*statistics*) and once on fresh tables with autovacuum off (*fresh*, as on a CI runner). For both it reads the view of *own* (2,000 writes that a barrier waits for) and of *peer* (the barrier and the writes after it) as an instance viewer, with `jit` on (the default) and off. It reports the total plan cost, planning, execution and JIT time of `EXPLAIN (ANALYZE)` of `deploymentDetailQuery`, the wall time of `deploymentDetail` from the client, and whether `deploymentDetail` finishes on a runtime pool. The test fails if a read misses the timeout or if a plan reaches the server's `jit_above_cost`. Its pools set `temp_file_limit` to 1 GB, so a runaway plan fails instead of filling the disk of the database host.

```sh
corepack pnpm exec tsc -b
docker run -d --name nsgfw247-pg -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_DB=nsgfw_test -p 127.0.0.1:55621:5432 postgres:17-alpine
export DATABASE_URL=postgres://postgres@127.0.0.1:55621/nsgfw_test
NSGFW_BENCH=1 NSGFW_BENCH_OUT=bench.json \
  corepack pnpm exec vitest run --project perf deployment-view.perf
# Other sizes, and the text plans of EXPLAIN (ANALYZE, BUFFERS):
NSGFW_BENCH=1 NSGFW_BENCH_SIDES=4000 NSGFW_BENCH_PLANS=plans \
  corepack pnpm exec vitest run --project perf deployment-view.perf
```

Windows developer host (Endorian), Docker Desktop with PostgreSQL 17 (`postgres:17-alpine`, default settings, `jit_above_cost` 100,000), 1 December 2026. *Before* is `17327f31` with one run per row, *After* the change below with the median of three runs per row. Times in ms. The rows are in [bench.json](bench.json).

### Before

| Scenario | Writes per side | Statistics | View | Plan cost | JIT on: execution (JIT) | JIT off: execution | Within 3 s, JIT on | Within 3 s, JIT off |
| --- | ---: | --- | --- | ---: | ---: | ---: | --- | --- |
| waiting | 500 | yes | own | 697,571,389 | 10,714 (10,553) | 166 | no | yes |
| waiting | 500 | yes | peer | 697,571,399 | 11,041 (10,864) | 210 | no | yes |
| waiting | 500 | no | own | 38,457 | 194 (0) | 192 | yes | yes |
| waiting | 500 | no | peer | 38,457 | 716 (0) | 716 | yes | yes |
| held | 500 | yes | own | 951,883,393 | 10,904 (10,766) | 147 | no | yes |
| held | 500 | yes | peer | 951,883,348 | 10,554 (10,389) | 179 | no | yes |
| held | 500 | no | own | 39,542 | 167 (0) | 178 | yes | yes |
| held | 500 | no | peer | 39,542 | 573 (0) | 579 | yes | yes |
| waiting | 2,000 | yes | own | 11,317,262,343 | 12,595 (10,171) | 2,580 | no | yes |
| waiting | 2,000 | yes | peer | 11,317,256,233 | 12,358 (9,987) | 2,761 | no | yes |
| waiting | 2,000 | no | own | 67,830 | 2,918 (0) | 2,916 | yes | yes |
| waiting | 2,000 | no | peer | 67,830 | 10,839 (0) | 10,517 | no | no |
| held | 2,000 | yes | own | 24,089,294,063 | 12,841 (10,672) | 2,333 | no | yes |
| held | 2,000 | yes | peer | 24,089,293,895 | 13,076 (10,807) | 2,505 | no | yes |
| held | 2,000 | no | own | 84,699 | 2,599 (0) | 2,590 | yes | yes |
| held | 2,000 | no | peer | 84,699 | 9,234 (0) | 9,104 | no | no |

Planning took 24 to 31 ms in every row. Two causes add up:

* **JIT.** With statistics the planner estimated hundreds to thousands of writes and charged every subquery per write that often. The list of other Environments' writes that wait for a write scanned `arm_resource_write` once per write and checked `writeWaitQuery` (about 1,800) as a filter on each row it read: 1,001 rows × 1,822 per write, times 382 estimated writes, made 697 million at 500 writes. Far above `jit_inline_above_cost` and `jit_optimize_above_cost` (500,000 each), PostgreSQL compiled with inlining and optimization on every read: about 10 s, independent of the number of writes. The dependencies of each write cost another 912 per write. Without statistics the estimate stays at one write and the plan below 100,000, so JIT never started there.
* **Quadratic execution.** With JIT off the read still grew with the square of the writes: 150 to 210 ms at 500, 2.3 to 2.8 s at 2,000 with statistics. Each write looked up its predecessors through `left join visible_writes prior on (prior.version,prior.id)=(case … end,dep.id)`, where the `CASE` hid the key of `arm_resource_write_pkey`, so the lookup hashed every visible write of the tenant for each write (524 ms of 740 at 500 on fresh tables). Each write also scanned the waits of the whole Deployment (`active_waits`), the waits of barriers in other Environments and all writes of other Environments. On fresh tables the planner rescanned these sets per write as nested loops, and the view of *peer* took 9 to 11 s at 2,000.

So both halves of the issue hold: at 500 writes the view of either Environment failed with the default settings, and `jit = off` alone fails at 2,000 on fresh tables and is within 3 s at 2,000 with statistics by a margin of a few hundred ms.

## Change

`deploymentDetailQuery` now reads each column of the writes once for the whole Deployment instead of once per write:

* The visible writes of the Deployment are read once (`key_writes`). The dependencies of all writes are expanded once. Each other Environment's latest Version of a predecessor and each predecessor row are looked up once per distinct key through the indexes (`arm_peer_write_history`, `arm_resource_write_pkey`), and the results go into `jsonb` maps keyed by Version and id.
* Dependencies, waits, waiting writes and attempts are each grouped by write id into one `jsonb` map. The list of writes reads its columns from these maps. A lookup in a `jsonb` object is a binary search, so the read stays linear whatever join order the planner picks. Without statistics the planner expects one row for each derived set and joined two of them as a nested loop, which rescanned one set for each row of the other.
* The maps are read through scalar subqueries. A first version joined the one-row map CTEs into the list of writes; every sort above that join then carried the whole map in each row, and at 2,000 writes PostgreSQL wrote about 34 GiB of temp files per read (4,474,267 blocks) (`external merge Disk: 4221120kB` for 4,000 rows). That run filled the disk of the developer host.
* The dependency expansion runs through `unnest(array(select jsonb_array_elements(…)))`, which the planner estimates at 10 rows where it estimates 100 per write for `jsonb_to_recordset`. With statistics the estimate of the expanded dependencies, and with it the sort and aggregate costs, drops tenfold.
* Writes of other Environments that wait for a write of this Deployment are found once: the pending writes there that depend on this Environment, grouped by Deployment, with `writeWaitQuery` evaluated once per Deployment with all their ids instead of once per write of this Deployment and per row read.
* The write counts read `key_writes` instead of scanning the visible writes again.
* The waits of each write take its status from `arm_resource_write` by primary key. `active_waits` holds only writes of `key_writes`, so the visibility check is already done. Joined to `visible_writes`, the planner on fresh tables expected one row on each side and rescanned all 4,000 waits for each of the 4,001 visible writes of both Environments (16 million rows removed by the join filter, 0.8 s at 2,000 writes per side).

The rows, their order and the `reason` values stay the same. `consumer_waits` selects non-barrier writes in other Environments whose dependencies name either this Environment (`peerEnvironment`) or this Version (`version`, used by inherited settle waits and replan settle witnesses that omit `peerEnvironment`), and filters active waits to this Version with `peerEnvironment` matching this Environment or null. `arm_resource_write_pkey` makes Version and id unique across Environments.

### After

| Scenario | Writes per side | Statistics | View | Plan cost | JIT on: execution (JIT) | JIT off: execution | Within 3 s, JIT on | Within 3 s, JIT off |
| --- | ---: | --- | --- | ---: | ---: | ---: | --- | --- |
| waiting | 500 | yes | own | 18,117 | 19 (0) | 24 | yes | yes |
| waiting | 500 | yes | peer | 18,127 | 64 (0) | 64 | yes | yes |
| waiting | 500 | no | own | 30,908 | 41 (0) | 24 | yes | yes |
| waiting | 500 | no | peer | 30,908 | 71 (0) | 63 | yes | yes |
| held | 500 | yes | own | 20,387 | 13 (0) | 12 | yes | yes |
| held | 500 | yes | peer | 20,342 | 43 (0) | 41 | yes | yes |
| held | 500 | no | own | 31,658 | 17 (0) | 14 | yes | yes |
| held | 500 | no | peer | 31,658 | 127 (0) | 129 | yes | yes |
| waiting | 2,000 | yes | own | 35,729 | 75 (0) | 59 | yes | yes |
| waiting | 2,000 | yes | peer | 35,739 | 216 (0) | 197 | yes | yes |
| waiting | 2,000 | no | own | 31,819 | 141 (0) | 145 | yes | yes |
| waiting | 2,000 | no | peer | 31,819 | 310 (0) | 312 | yes | yes |
| held | 2,000 | yes | own | 51,526 | 31 (0) | 32 | yes | yes |
| held | 2,000 | yes | peer | 51,361 | 161 (0) | 163 | yes | yes |
| held | 2,000 | no | own | 36,255 | 38 (0) | 37 | yes | yes |
| held | 2,000 | no | peer | 36,255 | 1,573 (0) | 1,659 | yes | yes |

Planning took 26 to 43 ms in every row, the read from the client 46 to 1,494 ms. No plan reached `jit_above_cost`, so PostgreSQL never compiled with JIT, and the times with JIT on and off agree. The largest temp file was 3.3 MB (a sort in the view of *peer* at 2,000 writes).

The view of *peer* in the held scenario on fresh tables is the slowest row: 1.56 s of its 1.73 s go to `active_waits`, the waits of the writes after the barrier from `writeWaitQuery` (`packages/db/src/arm-write-waits.ts`). There the planner joins `peer_write_confirmation` for each wait and scans `deployed_member` 2,000 times. This part of the read still grows with the square of the writes. With `NSGFW_BENCH_SIDES=4000` and one run per row:

| Scenario | Writes per side | Statistics | View | Plan cost | JIT on: execution (JIT) | JIT off: execution | Within 3 s, JIT on | Within 3 s, JIT off |
| --- | ---: | --- | --- | ---: | ---: | ---: | --- | --- |
| waiting | 4,000 | yes | own | 58,703 | 112 (0) | 106 | yes | yes |
| waiting | 4,000 | yes | peer | 58,713 | 414 (0) | 364 | yes | yes |
| waiting | 4,000 | no | own | 32,936 | 412 (0) | 388 | yes | yes |
| waiting | 4,000 | no | peer | 32,936 | 728 (0) | 690 | yes | yes |
| held | 4,000 | yes | own | 92,730 | 62 (0) | 52 | yes | yes |
| held | 4,000 | yes | peer | 92,404 | 472 (0) | 312 | yes | yes |
| held | 4,000 | no | own | 42,234 | 71 (0) | 68 | yes | yes |
| held | 4,000 | no | peer | 42,234 | 5,685 (0) | 6,006 | no | no |

At 4,000 writes per side the held view of *peer* on fresh tables misses the 3 s timeout, and with statistics the plan cost of the held scenario comes within 8 % of `jit_above_cost`. The plan cost grows with the writes, so a larger Deployment crosses it; PostgreSQL then compiles without inlining and optimization until `jit_inline_above_cost` and `jit_optimize_above_cost` (500,000 each).
