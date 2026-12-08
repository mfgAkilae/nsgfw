# Issue 221 member-step boundaries as barriers

The write plan states a member-step boundary between groups of network interfaces as a barrier ([ADR 0024](../../adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md)): every last-step write of the group waits until every first-step write before it has succeeded, and then the Settle time. Whether two network interfaces are bound depends only on the ASGs of their atoms and on the ASGs that the NSGs of their subnets reference, so the planner groups the interfaces by both and no longer walks every pair. A group whose edges list no more writes than a barrier stays edges. A Deployment stores a barrier as one row of kind `memberBarrier` in the Environment of the writes after it, and the worker confirms it without writing to Azure.

This page records the engine benchmark of [#209](../member-steps-209/MEASURE.md) before and after, with network interface IDs as Azure resource IDs, and how the plan was checked against the plan before this issue.

## Engine benchmark

`packages/engine/test/member-steps.perf.test.ts` runs in the `perf` Vitest project, which exists only with `NSGFW_BENCH=1`. It moves N network interfaces of an app subnet from `asg-blue` to `asg-green` (`packages/engine/test/member-scale.ts`, rule sets as in #209). Since issue 221 the interface IDs are Azure resource IDs (`/subscriptions/…/networkInterfaces/app-00000`), and each row adds `planBytes` (the plan as JSON), `barriers`, `barrierEdges` (the edges the barriers stand for) and `barrierEdgeBytes` (those edges as JSON).

```sh
corepack pnpm exec tsc -b
NSGFW_BENCH=1 NSGFW_BENCH_OUT=bench.json \
  corepack pnpm exec vitest run --project perf member-steps.perf
# Also run the planner before issue 209 and the write plan before issue 221,
# and check that both plan the same:
NSGFW_BENCH=1 NSGFW_BENCH_REFERENCE=1 NSGFW_BENCH_SIZES=50,200 NSGFW_BENCH_RUNS=1 \
  NSGFW_BENCH_OUT=reference.json corepack pnpm exec vitest run --project perf member-steps.perf
```

Windows developer host (Endorian), Node 25.4, 1 December 2026, median of three runs. Times in ms. *Before* is the "after" column of the #209 run on the same host and day, the state this branch starts from; it used short interface IDs. *After* is this branch with Azure resource IDs.

| Rule set | NICs | planWrites before | planWrites after | planner before | planner after | Edges before | Edges and barriers after | Plan JSON after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| trivial | 2,000 | 44 | 46 | 54 | 42 | 0 | 0 | 1.5 MB |
| realistic | 200 | 66 | 10 | 19 | 8 | 40,000 | 0 edges, 1 barrier | 0.34 MB |
| realistic | 1,000 | 1,812 | 29 | 117 | 23 | 1,000,000 | 0 edges, 1 barrier | 1.7 MB |
| realistic | 2,000 | 9,626 | 71 | 479 | 67 | 4,000,000 | 0 edges, 1 barrier | 3.4 MB |
| fallback | 2,000 | 133 | 90 | 120 | 84 | 2,000 | 2,000 edges | 1.9 MB |

At 2,000 interfaces the barrier stands for 4,000,000 edges. As JSON with these IDs they take 1,296,000,000 bytes (`barrierEdgeBytes`), the 1.3 GB that #209 estimated and more than a V8 string holds. The whole plan with the barrier takes 3,426,393 bytes and 5 ms to serialize. The planner got faster too: it no longer tests 4 million pairs, only each first-step group against each last-step interface.

The reference run plans 50 and 200 interfaces of every rule set with the planner before #209 and the write plan before this issue, and the benchmark asserts that writes, steps and every edge with its wait and Crossing flows are the same once barriers are expanded:

| Rule set | NICs | Planner before #209 | planWrites before #209 and #221 | planWrites after |
| --- | ---: | ---: | ---: | ---: |
| realistic | 50 | 848 | 812 | 5 |
| realistic | 200 | 17,495 | 17,621 | 8 |
| fallback | 50 | 3,646 | 3,519 | 37 |
| fallback | 200 | 118,137 | 142,209 | 11 |

## Equivalence

`packages/engine/test/reference/write-plan.ts` is the write plan before this issue, with the member-step planner before #209. Only tests expand a barrier into its edges (`packages/engine/test/member-barriers.ts`).

* `member-steps-equivalence.unit.test.ts` replays every engine test file that plans member steps (`member-steps`, `preview-member-writes`, `member-barriers`) with `planMemberSteps` and `planWrites` wrapped. Each call also runs the reference and compares the planner's boundaries as pairs, and the write plan's writes, steps and expanded edges with waits and Crossing flows, or the failure with its reason, flows and cycle.
* `member-steps-property.unit.test.ts` compares both write plans on the 120 random member steps of #209, turned into write states with numbered subnets and the Managed ASGs their members hold (3 of them carry barriers), on tiers of 2, 3, 12 and 40 interfaces of all four rule sets, and on the case that names the first pair above the combination limit.
* `member-barriers.unit.test.ts` checks the barrier of a tier, a boundary that stays edges, one barrier per Environment of the writes after it, barrier names, and a write behind both a barrier and an NSG edge.

The Deployment side runs in `apps/server/test/member-barriers.db.test.ts` against PostgreSQL 17: the worker confirms the barrier at the last leave's success and starts every join at least one Settle time later; a plan stored with one edge per pair runs the same way; a failed leave holds the barrier and the joins; a worker before 053 cannot claim the Environment while the barrier is unfinished; an older Preview worker and reader stay away from Previews with barriers.

## Not measured

* The full estate of #209 (`../member-steps-209/repro`) with both ASGs in the app Zone's own NSG. In that estate db carries blue and green through the IP fallback, so no boundary edges occur. A run needs Rules that put blue and green on the app Zone's NSG in `member-estate.mjs` and the #128 harness worktrees, which this change did not set up. The engine benchmark covers the plan; at the design target the object edit of #209 still dominates the Preview time.
* The Mac run of #209 is still open.
