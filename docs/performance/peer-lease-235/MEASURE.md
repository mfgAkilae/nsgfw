# Issue 235 peer lease check in linear time

`onlyPeerWork` (`packages/db/src/arm-write-waits.ts`) decides whether a worker may release the lease of an Environment because only work that waits for another Environment is left. The scheduler (`dueArmDeployments`), the worker before it parks a Deployment and `prepareDeployment` evaluate it for each waiting or running Deployment.

Before this issue it walked the writes that wait for a peer recursively against all local writes of the Deployment. Each step of the walk compared every newly held write with every local write by expanding that write's dependencies, so a barrier with 2,000 writes after it cost 2,000 × 2,000 comparisons per step. The writes that wait for a peer came from `writeWaitQuery`, which looked up each predecessor with one `CASE` for local and peer dependencies; the `CASE` hid both keys from the indexes, so each lookup scanned `arm_resource_write`.

Now every pending write must wait for a peer or for a pending write of the same Version. The local writes of a Version form no cycle, so this holds exactly when the recursive walk reached every pending write. Two hash joins check it, and `writeWaitQuery` looks a local predecessor up by its key and a peer predecessor through `arm_peer_write_history`, as `barrierBefores` already did since #221.

## Benchmark

`packages/db/test/peer-lease.perf.test.ts` runs in the `perf` Vitest project, which exists only with `NSGFW_BENCH=1`. Each scenario migrates a fresh schema and seeds one waiting Deployment in Environment *peer*: a member-step barrier with `NSGFW_BENCH_AFTERS` network interface writes after it (Settle time 60 s), and the writes before it in Environment *own*.

| Scenario | Barrier | Writes before it | Older writes in own |
| --- | --- | ---: | ---: |
| held | confirmed, held again by Drift on the network interface before it | 1 | 0 |
| waiting | pending, its write before it pending | 1 | 0 |
| waiting-befores | pending, all writes before it pending | `NSGFW_BENCH_BEFORES` | 0 |
| waiting-history | as waiting-befores | `NSGFW_BENCH_BEFORES` | `NSGFW_BENCH_HISTORY`, the same interfaces in older Versions |

The test asserts that `onlyPeerWork` returns true and that `dueArmDeployments` leaves *peer* out. It reports the median of three `EXPLAIN (ANALYZE)` runs of `select onlyPeerWork(...) from arm_deployment d` for the Deployment of *peer* (planning, execution, JIT), the median wall time of `dueArmDeployments` from the client, and whether `dueArmDeployments` finishes on a runtime pool, which sets `statement_timeout` to 3 s (`openDatabase`). The measuring pool runs without that timeout, so a slow check is measured instead of cancelled. `analyze` runs after seeding.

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

After this issue the plans show a hash join of the local dependencies against the pending writes and a hash right join for the final check; the predecessor lookups use `arm_resource_write_pkey` and `arm_peer_write_history`.

### Scaling after the change

| Scenario | 1,000 | 2,000 | 4,000 |
| --- | ---: | ---: | ---: |
| held | 14 | 23 | 47 |
| waiting | 13 | 25 | 52 |
| waiting-befores | 24 | 61 | 120 |
| waiting-history (10 older writes per interface) | 32 | 53 | 109 |

Execution time of `onlyPeerWork` in ms; the column is the number of writes after the barrier, and for the last two rows also the number of writes before it. Doubling the writes doubles the time.

## Equivalence

`member-barriers.db` calls `onlyPeerWork` directly; it, `nsg-nic-barriers.db`, `membership-drift.db` and the peer, lease and Settle tests of `versions.db` also reach it through `dueArmDeployments`, the worker and `prepareDeployment`. They pass unchanged, as do `deployment-access.db` and `terraform-member-steps.db`, which read the same waits, apart from two expectations of `heldMemberBarriers` that now include the write before the barrier and its resource. The new check differs from the walk only on a cycle of pending local writes of one Version, which no write plan contains: the engine orders the writes or fails the plan as not orderable.

## The Deployment view

A confirmed barrier that a write before it in another Environment holds again now shows in both Deployments (`packages/db/src/deployment-views.ts`):

* The Deployment of the writes before it lists the barrier as a waiting write of the write that holds it, with the reason: an unconfirmed Handover of that Environment, a write in flight or uncertain on the resource, Drift on it, or an NSG or subnet that lacks the content the barrier waits for (`barrierHolds`). Before, `boundary_waits` read only pending barriers.
* The writes after it name that write, its Environment and its resource, with a link, as its edge would (`heldBarriers` returns the write and its resource). Before, they named the barrier row of their own Deployment.

`member-barriers.db` checks all four reasons and both sides; the test fails on `0e7097bb`.

## Not measured

* The Deployment view at this size. The new query reads the confirmed barriers of the other Environments once per request and only those that still hold a waiting write; its cost was not measured.
* The failure path of the worker (`blocked` in `packages/db/src/arm-deployments.ts`) walks held writes recursively in the same way. This issue does not change it.
* Windows with Docker Desktop is not the Mac of #128.
