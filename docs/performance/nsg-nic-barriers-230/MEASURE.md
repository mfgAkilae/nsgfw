# Issue 230 NSG writes held by member steps as barriers

A member step holds back an NSG write in the VNet of one of its network interfaces, or one that changes a flow to or from their IPs ([ADR 0024](../../adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md)). Each such NSG write waited for the first-step write of every network interface that holds it, and held back each of their last-step writes, with one edge per pair: C × N edges per side for C NSG writes and N network interfaces. [#221](../member-barriers-221/MEASURE.md) turned the boundaries between first-step and last-step writes into barriers and left these edges alone.

Now the planner collects, for every held write, the writes it waits for with their wait. Writes that wait for the same writes with the same wait form a group: NSG and subnet writes after the same first-step writes, and last-step writes of one Environment after the same NSG and subnet writes with the same Settle time (the private endpoint Settle time for NSGs of private endpoint subnets). A group becomes a barrier when its edges would list more writes than the barrier (product above sum), as in #221; smaller groups stay edges. The engine does not know the Environment of an NSG write, so the Deployment stores a barrier whose NSG and subnet writes after it lie in several Environments as one row per Environment, each named by the barrier and the Environment.

The rows have the format of migration 053: kind `memberBarrier`, dependencies with `wait` and `seconds`. Workers, the Terraform stage, the Deployment view, the Preview projection and the locks of 053 treat a barrier row the same, whatever writes stand before or after it, so no new migration and no new fence are needed.

This page records the engine benchmark, the #128 harness at the design target, and the equivalence checks.

## Engine benchmark

`packages/engine/test/member-steps.perf.test.ts` takes `NSGFW_BENCH_NSGS`, a list of counts of spoke subnets in the VNet of the moving network interfaces whose NSGs change a literal rule in the same Change set (`memberMove` in `packages/engine/test/member-scale.ts`). Each count is a row of its own.

```sh
corepack pnpm exec tsc -b
NSGFW_BENCH=1 NSGFW_BENCH_NSGS=0,200 NSGFW_BENCH_OUT=bench.json \
  corepack pnpm exec vitest run --project perf member-steps.perf
# Also run the reference planner and write plan before issues 209 and 221,
# and assert that both plan the same:
NSGFW_BENCH=1 NSGFW_BENCH_REFERENCE=1 NSGFW_BENCH_RULES=trivial,realistic \
  NSGFW_BENCH_SIZES=50,200 NSGFW_BENCH_NSGS=0,20,200 NSGFW_BENCH_RUNS=1 \
  NSGFW_BENCH_OUT=reference.json corepack pnpm exec vitest run --project perf member-steps.perf
```

Windows developer host (Endorian), Node 25.4, 1 December 2026, median of three runs, times in ms. *Before* is base `83dca694` (#221 on 049–052) with this branch's `member-scale.ts` and benchmark copied in; *after* is this branch. Interface IDs are Azure resource IDs.

| Rule set | NICs | Changed NSGs | planWrites before | planWrites after | Edges before | Edges and barriers after | Plan JSON before | Plan JSON after |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| trivial | 2,000 | 200 | 877 | 469 | 400,000 | 0 edges, 1 barrier | 82.5 MB | 1.8 MB |
| realistic | 200 | 200 | 142 | 93 | 80,000 | 0 edges, 3 barriers | 16.6 MB | 0.42 MB |
| realistic | 1,000 | 200 | 766 | 525 | 400,000 | 0 edges, 3 barriers | 82.7 MB | 2.0 MB |
| realistic | 2,000 | 200 | 1,796 | 1,044 | 800,000 | 0 edges, 3 barriers | 165.4 MB | 4.0 MB |
| fallback | 2,000 | 200 | 973 | 701 | 402,000 | 0 edges, 1 barrier | 82.9 MB | 1.8 MB |
| realistic | 2,000 | 0 | | 88 | | 0 edges, 1 barrier | | 3.4 MB |

The trivial and fallback sets move every network interface in one write before the NSG writes, so only the barrier from the first-step writes to the NSG writes remains. In the realistic set the 200 NSG writes sit between leaves and joins: one barrier from the leaves to the NSG writes, one from the NSG writes to the joins, and the boundary barrier of #221. Without changed NSGs the plan is the one of #221. Most of the remaining planWrites time is the hold test of each NSG change against each network interface, which this issue does not change.

The reference run plans 50 and 200 interfaces with 0, 20 and 200 changed NSGs for the trivial and realistic rule sets with the planner before #209 and the write plan before #221. For all 12 rows the benchmark asserts that writes, steps and every edge with its wait and Crossing flows are the same once barriers are expanded. Reference times at 200 interfaces: about 23 s for the realistic set, 0.15 s for the trivial one.

## The #128 harness at the design target

The scenario of [member-steps-209](../member-steps-209/MEASURE.md#load-test-scenario) gets two optional arguments. VARIANT `app-asgs` adds Rules blue → app on 9100 and green → app on 9101, so the app Zone's NSG references both ASGs, and seeds the Deployed state as the inventory poll states it (ASG support known, the tool's marker on both ASGs), so Deployed and target NSGs both reference the ASGs. Leaves of blue then go first and joins of green last, and every leave bounds every join: the N² case of #221. SPOKES adds that many Zones (10.201.1.0/24 onwards) whose subnets support no ASGs, with one Rule blue → spokes on 5432; their NSGs list blue's IPs through the IP fallback and change with the move, so 200 spokes give 200 NSG writes in the VNet of the moving interfaces.

The Windows host has no local PostgreSQL, so `member-docker.sh` here runs one wave on a fresh `postgres:17` container (port 55943) instead of `member-arm.sh`:

```sh
corepack pnpm build
bash docs/performance/member-steps-209/repro/prepare.sh docs/performance/member-steps-209/repro "$PWD"
for nics in 1000 2000; do
  bash docs/performance/nsg-nic-barriers-230/member-docker.sh out "w$nics" full "$nics" strict 1 app-asgs 0
  bash docs/performance/nsg-nic-barriers-230/member-docker.sh out "w$nics-s200" full "$nics" strict 1 app-asgs 200
done
```

Windows developer host (Endorian), Docker Desktop with PostgreSQL 17 (default settings), Node 25.4, 1 December 2026. Full estate: 20,002 Zones, 10,000 Rules, 10,000 Objects plus the member VNet. One wave each, one Editor unless stated. *After* is this branch (uncommitted on `83dca694`); *before* is base `83dca694` built from `git archive` with the same harness files. Times in ms; the artifact is the Preview as the API returns it. The summary lines are in [waves.json](waves.json).

| Build | NICs | Spoke NSGs | Editors | Edit→ready p95 | PUTs p95 | After the PUTs p95 | Edges | Barriers | Artifact |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| after | 1,000 | 0 | 1 | 7,692 | 1,475 | 6,217 | 0 | 1 (leaves → joins) | 6.1 MB |
| after | 2,000 | 0 | 1 | 9,102 | 1,767 | 7,335 | 0 | 1 | 9.99 MB |
| after | 2,000 | 0 | 4 | 11,557 | 3,696 | 7,866 | 0 | 1 | 9.99 MB |
| after | 1,000 | 200 | 1 | 8,766 | 1,300 | 7,467 | 0 | 3 | 9.7 MB |
| after | 2,000 | 200 | 1 | 10,847 / 11,180 | 1,707 / 1,614 | 9,140 / 9,566 | 0 | 3 | 16.8 MB |
| before | 1,000 | 200 | 1 | 26,032 | 1,713 | 24,319 | 400,000 | 1 | 140.8 MB |
| before | 2,000 | 200 | 1 | no Preview within 120 s | | | | | |

Two runs of the 2,000 × 200 wave are shown. Without spokes, before and after plan the same; #221 measured that case only in the engine.

**What the artifact holds.** At 2,000 interfaces and 200 spoke NSGs the artifact splits into `plan` 5.6 MB (writes 3.9 MB, steps 0.6 MB, barriers 1.1 MB, edges none) and `preview` 11.2 MB. The `preview` part shows the content of the 200 changed NSGs, each listing about 2,000 IPs of blue through the IP fallback before the move. That is the content of the NSGs this scenario changes, not the write order. Whether spoke NSGs that change less content, such as the engine benchmark's one literal rule each, give a smaller `preview` part is not measured: every harness wave changes the spokes through the IP fallback, and all spokes lie in the VNet of the moving interfaces. Before this issue the same wave at 1,000 interfaces had a 133.9 MB `plan`, of which 131.4 MB were 400,000 edges, and at 2,000 interfaces no Preview within the harness deadline.

**The design target holds the write plan, not the edit time.** Edit→ready stays at 7.7 to 11.6 s at 1,000 to 2,000 interfaces. As #209 found, the object edit and the Preview's work outside the write plan dominate; in the engine benchmark the write plan takes 0.1 s without spokes and 1 s with 200 changed NSGs.

## Equivalence

`packages/engine/test/reference/write-plan.ts` stays the write plan before #221, with one edge per pair. Barriers are expanded only in tests (`packages/engine/test/member-barriers.ts`).

* `member-steps-equivalence.unit.test.ts` replays `member-barriers.unit.test.ts`, which now has two small cases of this issue: three changed NSGs between leaves and joins of twelve interfaces (three barriers, no edges), and two of them in private endpoint subnets (a barrier with the private endpoint Settle time, and the third NSG as twelve edges).
* `member-steps-property.unit.test.ts` compares both write plans on the 120 random member steps of #209, in one and in two Environments. Their random NSG changes give 16 barriers of held writes besides the boundary barriers.
* `member-barriers-size.unit.test.ts` keeps the plan of 200 changed NSGs and 2,000 moving interfaces under 10 MB as JSON. The equivalence test does not import it.
* `packages/db/test/barrier-rows.unit.test.ts` checks the rows per Environment of the NSG writes after a barrier.
* `apps/server/test/nsg-nic-barriers.db.test.ts` runs a Deployment through the worker against PostgreSQL 17: three leaves, then two NSG writes a Settle time after the last leave, then three joins a Settle time after the last NSG write, through three barrier rows that each succeed with the last write before them. The Deployment view does not count them as writes. A second test supersedes the Deployment once the barrier before the joins is confirmed: the new Version inherits the Settle floor of the leaves, as the edges gave it, not one after the NSG writes. Without the filter in the Deployment's recent writes (`packages/db/src/deployment-plan.ts`) that test fails. A third test moves the start of the Settle time past the window of recent writes, as a worker restart does; the superseding Version still gets the Crossing flow from the NSG writes before the confirmed barrier. Two tests run the NSG writes in a second Environment: a Version that changes them while the joins wait gives the joins a new barrier, and one written there before the Deployment of the joins plans again holds the joins until it does.
* `apps/server/test/terraform-member-steps.db.test.ts`: in its #221 fixture three leaves now hold the two NSG writes through a barrier too; the pull request groups and their order are unchanged.

## Limits

* The second acceptance criterion of #230, a Preview under 10 MB for 200 changed NSGs and 2,000 moving interfaces in one VNet, holds for the write plan only: 4.0 MB in the engine benchmark, 5.6 MB as the `plan` part in the harness. The whole Preview of that wave is 16.8 MB; the same wave without NSG writes is already 9.99 MB.
* Windows with Docker Desktop is not the Mac of #128. Docker Desktop adds I/O and CPU variance; the two 2,000 × 200 runs differ by 3%. One wave per row.
* The harness spokes reach 200 changed NSGs through the IP fallback, which makes their content large, and they all lie in the VNet of the moving interfaces. A Change set that changes 200 NSGs for other reasons, or in other VNets, carries other content.
* The NSG writes after one barrier in several Environments are tested through the row split only (`barrier-rows.unit.test.ts`). Two Environments run through the worker only with the NSG writes before the barrier in the other Environment (`nsg-nic-barriers.db.test.ts`).
