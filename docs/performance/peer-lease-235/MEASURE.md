# Issue 235 peer lease check in linear time

`onlyPeerWork` (`packages/db/src/arm-write-waits.ts`) decides whether a worker may release the lease of an Environment because only work that waits for another Environment is left. The scheduler (`dueArmDeployments`), the worker before it parks a Deployment and `prepareDeployment` evaluate it for each waiting or running Deployment.

Before this issue it walked the writes that wait for a peer recursively against all local writes of the Deployment. Each step of the walk compared every newly held write with every local write by expanding that write's dependencies, so a barrier with 2,000 writes after it cost 2,000 × 2,000 comparisons per step. The writes that wait for a peer came from `writeWaitQuery`, which looked up each predecessor with one `CASE` for local and peer dependencies; the `CASE` hid both keys from the indexes, so each lookup scanned `arm_resource_write`.

Now every pending write must wait for a peer or for a pending write of the same Version. While the local edges of a Version form no cycle (see [Equivalence](#equivalence)), this holds exactly when the recursive walk reached every pending write. Two joins check it, and `writeWaitQuery` looks a local predecessor up by its key and a peer predecessor through `arm_peer_write_history`, as `barrierBefores` already did since #221.

The worker's check whether the writes of a running Deployment have ended (`endedDeploymentsQuery` in `packages/db/src/arm-deployments.ts`) walked the writes that a failure or a peer holds in the same recursive way. It now uses the same rule (`failureEndsWork`): once a write failed or is uncertain, every pending write must wait for a peer or for a pending, failed or uncertain write of the same Version.

## Benchmark

`packages/db/test/peer-lease.perf.test.ts` runs in the `perf` Vitest project, which exists only with `NSGFW_BENCH=1`. Each scenario migrates a fresh schema and seeds one waiting Deployment in Environment *peer*: a member-step barrier with `NSGFW_BENCH_AFTERS` network interface writes after it (Settle time 60 s), and the writes before it in Environment *own*.

| Scenario | Barrier | Writes before it | Older writes in own |
| --- | --- | ---: | ---: |
| held | confirmed, held again by Drift on the network interface before it | 1 | 0 |
| waiting | pending, its write before it pending | 1 | 0 |
| waiting-befores | pending, all writes before it pending | `NSGFW_BENCH_BEFORES` | 0 |
| waiting-history | as waiting-befores | `NSGFW_BENCH_BEFORES` | `NSGFW_BENCH_HISTORY`, the same interfaces in older Versions |
| running-held | as held, but the Deployment of *peer* is running | 1 | 0 |
| running-held-failed | as running-held, plus a failed write of *peer* that the barrier does not order | 1 | 0 |

For the first four scenarios the test asserts that `onlyPeerWork` returns true and that `dueArmDeployments` leaves *peer* out. It reports the median of three `EXPLAIN (ANALYZE)` runs of `select onlyPeerWork(...) from arm_deployment d` for the Deployment of *peer* (planning, execution, JIT, total plan cost), the median wall time of `dueArmDeployments` from the client, and whether `dueArmDeployments` finishes on a runtime pool, which sets `statement_timeout` to 3 s (`openDatabase`). For the two running scenarios it measures `endedDeploymentsQuery` the same way and asserts that only the failure ends the Deployment: running-held returns no row, running-held-failed returns the Deployment with its error. The measuring pool runs without the timeout, so a slow check is measured instead of cancelled. `analyze` runs after seeding. The test fails if a check misses the timeout on the runtime pool or if its plan cost, or that of the scheduler's whole query (`dueArmDeploymentsQuery`), reaches the server's `jit_above_cost`.

```sh
corepack pnpm exec tsc -b
docker run -d --name nsgfw235-pg -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_DB=nsgfw_test -p 127.0.0.1:55582:5432 postgres:17
export DATABASE_URL=postgresql://postgres@127.0.0.1:55582/nsgfw_test
NSGFW_BENCH=1 NSGFW_BENCH_OUT=bench.json \
  corepack pnpm exec vitest run --project perf peer-lease.perf
# Other sizes, and the text plans of EXPLAIN (ANALYZE, BUFFERS):
NSGFW_BENCH=1 NSGFW_BENCH_AFTERS=4000 NSGFW_BENCH_BEFORES=4000 NSGFW_BENCH_HISTORY=40000 \
  NSGFW_BENCH_PLANS=plans corepack pnpm exec vitest run --project perf peer-lease.perf
```

Windows developer host (Endorian), Docker Desktop with PostgreSQL 17.12 (default settings, JIT on), Node 25.4, 1 December 2026. *Before* is this benchmark on the unchanged sources of `0e7097bb`; *after* is this branch. Times in ms. The rows are in [bench.json](bench.json).

### 2,000 writes after the barrier

| Scenario | Writes before | Older writes | onlyPeerWork before | onlyPeerWork after | dueArmDeployments before | dueArmDeployments after | Within 3 s before | Within 3 s after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| held | 1 | 0 | 3,406 | 23 | 2,814 | 26 | yes | yes |
| waiting | 1 | 0 | 3,338 | 25 | 2,691 | 27 | yes | yes |
| waiting-befores | 2,000 | 0 | 6,098 | 61 | 4,878 | 62 | no | yes |
| waiting-history | 2,000 | 20,000 | 6,303 | 53 | 6,937 | 53 | no | yes |

Planning took 3 ms and JIT did not start in any run. Before this issue, `dueArmDeployments` exceeded the runtime's statement timeout with 2,000 writes on each side of the barrier, so the scheduler's query failed instead of answering slowly.

### Where the time went before

In the plans of `0e7097bb` the recursive walk took 95 to 99.5% of the execution time:

* held: the 2,000 writes after the barrier wait for a peer through it. The one step of the walk expanded dependencies 4,000,000 times (2,000 held × 2,000 local writes): 3.5 s of 3.6 s.
* waiting: the barrier waits for its peer, so the walk takes two steps, the barrier and then the 2,000 writes after it: 4,004,001 expansions, 3.5 s.
* waiting-befores and waiting-history: the same two steps, but the barrier lists 2,000 dependencies, and the walk expanded them again for each of the 2,000 writes after it: 6.2 s and 6.1 s. Another 230 to 330 ms went to `writeWaitQuery`, whose 2,001 predecessor lookups each scanned `arm_resource_write` (4,000 rows removed by the filter per lookup) or walked its primary key from the newest Version down.

After this issue the plans of these scenarios show a hash join of the local dependencies against the pending writes and a hash right join for the final check (see [Limit](#limit) for when the planner picks nested loops instead); the predecessor lookups use `arm_resource_write_pkey` and `arm_peer_write_history`.

### Scaling after the change

| Scenario | 1,000 | 2,000 | 4,000 |
| --- | ---: | ---: | ---: |
| held | 14 | 23 | 47 |
| waiting | 13 | 25 | 52 |
| waiting-befores | 24 | 61 | 120 |
| waiting-history (10 older writes per interface) | 32 | 53 | 109 |

Execution time of `onlyPeerWork` in ms; the column is the number of writes after the barrier, and for the last two rows also the number of writes before it. Doubling the writes doubles the time.

## The failure path of the worker

Before each sweep ends, `runWrites` asks `endedDeploymentsQuery` which running Deployments of the Environment have ended. A failure ends a Deployment once nothing is in flight and every pending write waits for a failed or uncertain write or for a peer, directly or through pending writes before it. On `6f2e2580` the query walked those writes recursively against every pending write, as `onlyPeerWork` had.

Windows developer host (Endorian), Docker Desktop with PostgreSQL 17.12 (default settings, `jit_above_cost` 100,000), 1 December 2026. *Before* is `6f2e2580` with the query moved unchanged into `endedDeploymentsQuery`; *after* is this branch. Times in ms; *sweep* is the wall time of the query from the client. The rows are under `failurePath` in [bench.json](bench.json).

| Scenario | Writes after | Plan cost before | Plan cost after | Execution before | JIT before | Execution after | JIT after | Sweep before | Sweep after | Within 3 s before | Within 3 s after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| running-held | 2,000 | 535,299 | 2,516 | 1,666 | 1,665 | 1 | 0 | 1,610 | 6 | yes | yes |
| running-held-failed | 2,000 | 535,656 | 2,564 | 3,242 | 1,773 | 23 | 0 | 3,278 | 24 | no | yes |
| running-held | 4,000 | | 2,915 | | | 2 | 0 | | 7 | | yes |
| running-held-failed | 4,000 | | 2,966 | | | 49 | 0 | | 46 | | yes |

Before, the planner estimated the recursive CTE and the lookup of each pending write in it at about 535,000, above `jit_above_cost`, so PostgreSQL compiled the query with JIT on every sweep: 1.6 to 1.8 s, also when no write had failed and the walk found nothing. With a failure the walk added about 1.5 s (each step compared every held write with every pending write through its dependencies), and the query missed the runtime's 3 s statement timeout. `runArmDeployment` then threw before it set the status `failed` and before it parked the Deployment, so every sweep repeated the timeout and the Deployment stayed `running`, unable to end or to start again by Retry. `member-barriers.db` reproduces that through the worker: on `6f2e2580` its test fails with `canceling statement due to statement timeout`.

After, `failureEndsWork` runs only while a pending or inflight write is left. It reads the pending writes that wait for a peer (`writeWaitQuery`) and joins the local edges of the Version against its pending, failed and uncertain writes. The plan of running-held-failed (`EXPLAIN (ANALYZE, BUFFERS)` with `NSGFW_BENCH_PLANS`) costs 2,564 at its top node, far below `jit_above_cost`, so JIT does not start; in that run `writeWaitQuery` took 21 of 27 ms, and the final check is a hash right join of the pending writes against the held ones. Without a failure the check stops after it looked for a failed write, so running-held executes in 1 to 2 ms. Doubling the writes doubles the time.

## The scheduler's query

CI on `6f2e2580` (PR #244) failed 13 DB tests, nearly all with `canceling statement due to statement timeout` or `Query read timeout` in `dueArmDeployments`, although they hold only a handful of rows. `auto_explain` in the local test container showed why: the query cost 521,259, above `jit_above_cost` and also above `jit_inline_above_cost` and `jit_optimize_above_cost` (500,000 each). PostgreSQL compiled 609 functions with inlining and optimization on every call, 1.8 to 1.9 s locally and longer than 3 s on the CI runner.

The planner charges a filter for every row its scan reads, not only for the rows the cheaper conditions leave. `dueArmDeployments` checked the peer lease (`onlyPeerWork`, about 2,600 per call) inside the scan of the Environments, once for each Deployment that the index on `environment_id` returns. Without statistics the planner takes the `environment` table for about 197 rows: 197 × 2,644 ≈ 521,000. With statistics, the Deployments of each Environment multiply it instead, and the cost grows with every Version. Production meets both: a small `environment` table may never reach the autovacuum analyze threshold, and Deployments accumulate.

`dueArmDeploymentsQuery` now finds the waiting Deployments of the tenant first, behind `offset 0`, and checks each of them once in a materialized CTE; the Environments read the result through a hashed subplan. Total plan cost of `dueArmDeploymentsQuery`, before is `6f2e2580`; the rows with statistics are under `scheduler` in [bench.json](bench.json):

| Setup | Before | After |
| --- | ---: | ---: |
| Test fixture of `member-barriers.db`, no statistics | 521,263 | 21,553 |
| held, 2,000 writes after the barrier, analyzed | 5,362 | 2,849 |
| waiting-history, 2,000 writes and 20,000 older ones, analyzed | 55,543 | 7,512 |
| held, 4,000 writes, analyzed | 6,425 | 3,537 |
| waiting-history, 4,000 writes and 40,000 older ones, analyzed | 90,189 | 13,068 |

`member-barriers.db` asserts that the cost stays below `jit_above_cost` without statistics (red on `6f2e2580` with 521,263), and the benchmark asserts it for every scenario. With `auto_explain.log_min_duration` at 250 ms, whole runs of `versions.db`, `drift.db`, `member-barriers.db`, `nsg-nic-barriers.db`, `deployment-access.db`, `membership-drift.db` and `terraform-member-steps.db` logged no plan with JIT and no statement timeout; the only statement above 250 ms waited for the lock on `audit_stdout`.

The other callers of `onlyPeerWork` and `failureEndsWork` (the worker's park and end queries, `prepareDeployment`) read the Deployments of one Environment through `arm_unfinished_deployments` or the primary key, where the planner expects one row.

## Equivalence

`member-barriers.db` calls `onlyPeerWork` directly; it, `nsg-nic-barriers.db`, `membership-drift.db` and the peer, lease and Settle tests of `versions.db` also reach it through `dueArmDeployments`, the worker and `prepareDeployment`. They pass unchanged, as do `deployment-access.db` and `terraform-member-steps.db`, which read the same waits, apart from two expectations of `heldMemberBarriers` that now include the write before the barrier and its resource.

Both checks decide as the walk did as long as the local edges of a Version form no cycle: no chain of edges without `peerEnvironment` and with the Version of the Deployment leads from a write back to itself. That precondition is narrower than "the engine refuses a plan it cannot order":

* The engine refuses a cyclic plan ("Not orderable."), but it checks one plan at a time.
* A Deployment that plans again under a newer Commit without rematerializing (`replan && !rematerialize` in `prepareDeployment`) keeps its local edges, its barriers and their edges, and adds the barrier rows and barrier edges of the new plan. No engine checks that union.
* The union has no cycle because of the order in which the engine puts kinds of writes. Every barrier, and every edge between writes of different kinds, leads forward through a created ASG, the first member step (`nic1:`), the NSG and subnet writes, the last member step (`nic2:`) and a deleted ASG. Only the edges among NSG and subnet writes stay within one kind, and the replan adds none of them: it adds only peer edges, edges to older Versions and barrier edges.
* `nsg-nic-barriers.db` checks this on a Deployment that plans again under a Version that changes only the NSGs of another Environment. After the replan its old barriers and the new one stand side by side, every local edge leads forward in that order, the edges within one kind all come from the original plan, and no write reaches itself.

Should an engine change break this order, a cycle shows differently than before. It never yields two workers, but `onlyPeerWork` parks such a Deployment as `waiting` once another of its writes waits for a peer, where the walk kept it `running` with its lease, and `failureEndsWork` ends it as `failed` after a failure, where the walk left it `running`. Either way the writes on the cycle never run.

Of several writes before a confirmed barrier that hold it again, `heldBarriers` names the first the barrier lists (`with ordinality`, ordered by it), so the worker, the send permit and the Deployment view name the same write. Before, `limit 1` had no order; PostgreSQL returned the first in practice because it scans the list in order, but nothing guaranteed it.

## The Deployment view

A confirmed barrier that a write before it in another Environment holds again now shows in both Deployments (`packages/db/src/deployment-views.ts`):

* The Deployment of the writes before it lists the barrier as a waiting write of the write that holds it, with the reason: an unconfirmed Handover of that Environment, a write in flight or uncertain on the resource, Drift on it, or an NSG or subnet that lacks the content the barrier waits for (`barrierHolds`). Before, `boundary_waits` read only pending barriers.
* The writes after it name that write, its Environment and its resource, with a link, as its edge would (`heldBarriers` returns the write and its resource). Before, they named the barrier row of their own Deployment.

`member-barriers.db` checks all four reasons and both sides; the test fails on `0e7097bb`.

## Not measured

* The Deployment view at this size. The new query reads the confirmed barriers of the other Environments once per request and only those that still hold a waiting write; its cost was not measured.
* Windows with Docker Desktop is not the Mac of #128, and not the CI runner (GitHub Actions with `postgres:17-alpine`), where the timeouts appeared. The fix rests on the plan cost, which does not depend on the host.

## Limit

The SQL does not force the hash joins. The planner estimates `local_work` from the average selectivity of `(environment_id, version)`, and in the scenarios above the measured Deployment dominates the table, so the estimate holds. The verification review measured a tenant with 200 Environments of 19 Deployments with 10 writes each, plus one running Deployment with many writes behind a peer barrier and one failure. There the planner picks nested loops over the CTE scans, and `endedDeploymentsQuery` turns quadratic:

| Writes | analyzed | without statistics |
| ---: | ---: | ---: |
| 2,000 | 559 ms | 583 ms |
| 5,000 | 1,478 ms | 3,479 ms |
| 20,000 | 34 s | 55 s |

`onlyPeerWork` in the scheduler took 0.53 s for a waiting Deployment with 3,000 writes and 2.3 s with 5,000. Above the 3 s `statement_timeout` the worker fails and the Deployment stays `running`; in the scheduler the whole query fails for the tenant.

The scheduler's plan cost grows by about 10 per pending write, summed over all waiting Deployments of the tenant: JIT starts at about 10,000 waiting writes, and 100 waiting Deployments with 2,000 writes each took 4.0 s (3.9 s before this issue). The scheduler skips Environments leased by another worker before the check.

So the acceptance size of this issue, 2,000 writes behind one barrier, holds with skew too. Larger Deployments and many large waiting Deployments are issue 250.
