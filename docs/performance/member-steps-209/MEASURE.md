# Issue 209 member steps at scale

The member-step planner ([ADR 0024](../../adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md)) now groups network interfaces into classes that no address set of the member step tells apart. A class holds interfaces with the same Deployed and target Managed ASGs whose IPv4 addresses lie in the same subnets, VirtualNetwork spaces, NSG rule sides and pinned External ASG members. Swapping two such interfaces maps every check onto itself, so the planner runs the single check, the pair check and the boundary test once per class and once per pair of classes. Only a class or pair of classes that fails is checked interface by interface, so failures keep their order and witnesses. Writes, steps, edges and waits stay per interface and unchanged.

An NSG rule side counts as one address set, the union of its literals, as the flow analysis evaluates it. Interfaces that the IP fallback lists on another NSG therefore share a class. An interface that shares an address with another, changes its IPv4 addresses or appears twice in a membership list stays alone.

This page records the engine benchmark before and after, the load-test scenario for the #128 harness, and a local check of that scenario. The Mac run at the design target is still open.

## Engine benchmark

`packages/engine/test/member-steps.perf.test.ts` runs in the `perf` Vitest project, which exists only with `NSGFW_BENCH=1`, so neither CI nor a plain `vitest run` starts it. It moves N network interfaces of an app subnet from `asg-blue` to `asg-green`. Ten admin interfaces keep `asg-admins`. Rule sets (`packages/engine/test/member-scale.ts`):

* **trivial**: three NSGs without ASG references, as in the issue.
* **realistic**: db allows blue on 5432 and green on 1433; app allows blue in on 9100 and denies green out to web; 20 literal rules per NSG. Leaves go first, joins last, and the app NSG references both ASGs, so every leave bounds every join (N² boundary edges).
* **fallback**: as realistic, but db lists the members' IPs, as the IP fallback does for an ASG object in another VNet. Deployed and target NSG contents differ.

```sh
corepack pnpm exec tsc -b
NSGFW_BENCH=1 NSGFW_BENCH_OUT=bench.json \
  corepack pnpm exec vitest run --project perf member-steps.perf
# Also time the planner before issue 209 and check that it plans the same:
NSGFW_BENCH=1 NSGFW_BENCH_REFERENCE=1 NSGFW_BENCH_SIZES=50,200 NSGFW_BENCH_RUNS=1 \
  NSGFW_BENCH_OUT=reference.json corepack pnpm exec vitest run --project perf member-steps.perf
# Compare both planners on 2,000 random member steps beyond the unit test's 120:
NSGFW_BENCH=1 NSGFW_FUZZ_OUT=fuzz.json \
  corepack pnpm exec vitest run --project perf member-steps-property.perf
```

`NSGFW_BENCH_SIZES`, `NSGFW_BENCH_RULES`, `NSGFW_BENCH_RUNS` (median of, default 3) and `NSGFW_BENCH_CAP_MS` (default 120 s) shape the run. Results go to `NSGFW_BENCH_OUT` as JSON, because Vitest hides the output of passing tests. For the random member steps, `NSGFW_FUZZ_FROM` (default 1001), `NSGFW_FUZZ_SEEDS` (default 2000) and `NSGFW_FUZZ_WIDE=1` (steps in which every network interface changes all seven ASGs, seconds each) shape the run; the tally goes to `NSGFW_FUZZ_OUT`.

Windows developer host (Endorian), Node 25.4, 1 December 2026. Times in ms. *planWrites* is the whole write plan, which the Preview runs; *planner* is `planMemberSteps` alone.

| Rule set | NICs | planWrites before | planWrites after | planner before | planner after | Edges |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| trivial | 200 | 35 | 4 | – | 4 | 0 |
| trivial | 1,000 | 709 | 17 | – | 18 | 0 |
| trivial | 2,000 | 2,892 | 44 | – | 54 | 0 |
| realistic | 200 | 16,160 | 66 | 22,522 | 19 | 40,000 |
| realistic | 400 | 102,127 | – | – | – | 160,000 |
| realistic | 1,000 | not run (> cap) | 1,812 | – | 117 | 1,000,000 |
| realistic | 2,000 | not run (> cap) | 9,626 | – | 479 | 4,000,000 |
| fallback | 50 | – | 14 | 4,234 | 27 | 50 |
| fallback | 200 | – | 23 | 129,731 | 16 | 200 |
| fallback | 1,000 | – | 62 | – | 59 | 1,000 |
| fallback | 2,000 | – | 133 | – | 120 | 2,000 |

The before columns ran on base `73e0b4c1`: planWrites through the unchanged engine, planner through the copy in `packages/engine/test/reference/member-steps.ts`. The trivial row matches the issue (52 ms, 0.84 s, 3.1 s).

**The realistic rule set stays above target.** Its N² boundary edges are the planner's output, not its work: 4 million edges at 2,000 interfaces take 9.1 of the 9.6 s, and as Preview JSON with Azure resource IDs they would need about 1.3 GB, more than a V8 string holds. Keeping the plan identical keeps those edges. A boundary that stands for "every first-step write of these interfaces before every last-step write" would need a change to ADR 0024 and to the plan format. Issue 221 made that change: [member-barriers-221](../member-barriers-221/MEASURE.md).

## Equivalence

* `packages/engine/test/member-steps-equivalence.unit.test.ts` runs every engine unit test file again with `planMemberSteps` wrapped: each call also runs the reference planner and compares plan or failure (reason, flows, witnesses, message) with `isDeepStrictEqual`. 13 calls, no difference.
* `packages/engine/test/member-steps-property.unit.test.ts` compares both planners on 200 random member steps (fixed seed; random NSG rows with ASGs, literals, VirtualNetwork, a pinned External ASG, shared addresses, address changes, interfaces only on one side) and on 12-interface tiers of all four rule sets of `member-scale.ts`. The `unorderable` tier fails with 12 single and 66 pair flows, each identical to the reference.

## Load-test scenario

`repro/` adds the member move to the #128 harness ([preview-slots-29cb5350](../preview-slots-29cb5350/README.md)). It reuses the pinned estate helpers of `6c92c41e` and the diagnostic API of `4842c72d`.

* `member-estate.mjs` seeds the #128 estate (20,000 Zones, 10,000 Rules, 10,000 Objects for `full`) plus one ARM VNet `members` with Zones `app` (10.200.0.0/20, strict or destination-enforced) and `db`. Managed ASG objects blue (N interfaces and an anchor) and green (an anchor) and two Rules: blue → db on 5432, green → db on 1433. It writes the Deployed state, the Deployed membership (`deployed_member`), Writer evidence, the network observation with the workload catalog and the inventory poll.
* `member-setup.mjs PROFILE NICS POSTURE` migrates and seeds.
* `member-client.mjs NICS [EDITORS]` starts the API, signs in the Editors, waits `BENCH_IDLE_MS` (15 s) and starts them together. Each Editor (`member-editor.mjs`, own thread) sends two object edits, blue without the tier and green with it, and polls the Preview until its summary is ready. Edit→ready runs from the first PUT, as in #128. The summary line adds the PUT time and the time after the last PUT, and reads one artifact for its NIC writes, edges and size.
* `member-arm.sh LABEL SLOTS PROFILE NICS POSTURE [EDITORS [VARIANT [SPOKES]]]` runs one wave on a fresh PostgreSQL cluster (port 55943), like `arm.sh` of #128 without its instrumentation.
* Issue 230 adds two optional arguments to `member-setup.mjs` and `member-arm.sh`. VARIANT `app-asgs` lets blue reach app on 9100 and green on 9101, so the app Zone's NSG references both ASGs, and seeds the Deployed state as the Preview translates it. SPOKES adds that many Zones whose subnets support no ASGs, so their NSGs list blue's IPs and change with the move. The summary line adds barriers, NSG writes, the plan's edges and barriers by kind and the bytes of the artifact's parts. Results: [nsg-nic-barriers-230](../nsg-nic-barriers-230/MEASURE.md).

With the translation of this estate, db carries blue and green through the IP fallback. Every join and leave goes into the first member step, the db NSG write follows, and there are no boundary edges. The N² case of the engine benchmark does not occur here.

### Run on the Mac

```sh
set -eu
repo=$(git rev-parse --show-toplevel)   # holds 6c92c41e and 4842c72d
commit=<commit under test>
run=$(mktemp -d /private/tmp/nsgfw209-run.XXXXXXXX)
mkdir -p "$run/out/build"
cp -R "$repo/docs/performance/member-steps-209/repro" "$run/repro"
cp "$repo"/docs/performance/preview-slots-29cb5350/repro/{locked.py,build.sh} "$run/repro/"
git -C "$repo" worktree add --detach "$run/src" "$commit"
python3 "$run/repro/locked.py" build "$run/src" bash "$run/repro/build.sh" "$run/out/build"
cd "$run/src"
bash "$run/repro/prepare.sh" "$run/repro" "$repo"
for nics in 1000 2000; do
  for posture in strict destination-enforced; do
    label="m$nics-$posture-s4"
    python3 "$run/repro/locked.py" "$label" "$run/src" \
      bash "$run/repro/member-arm.sh" "$label" 4 full "$nics" "$posture" 20
  done
done
cat "$run"/out/*/summary.json
```

`locked.py` and `build.sh` are the #128 heavy lock with its disk and memory guards and the offline build. For a control, run the same with base `73e0b4c1`; its waves may not finish within the 90 s deadline (`BENCH_DEADLINE_MS`).

### Local check

The scenario was validated on the Windows developer host against PostgreSQL 17 in Docker, Node 25.4. Edit→ready in ms, one wave each.

| Estate | NICs | Editors | Planner | Edit→ready p95 | PUTs p95 | After the PUTs p95 |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| pilot (204 Zones) | 200 | 1 | before | 1,956 | | |
| pilot | 1,000 | 1 | before | 6,688 | | |
| pilot | 2,000 | 1 | before | 24,147 | | |
| pilot | 200 | 1 | after | 1,331 | | |
| pilot | 1,000 | 1 | after | 1,668 | | |
| pilot | 2,000 | 1 | after | 2,289 | | |
| pilot | 1,000 | 4 | after | 1,387 | | |
| pilot | 2,000 | 4 | after | 1,814 | | |
| full (20,002 Zones) | 2,000 | 1 | before | no Preview within 430 s | | |
| full | 2,000 | 1 | after | 9,441 | 6,178 | 3,263 |

Before and after produced artifacts of the same size (pilot 2,000: 6,840,777 bytes, 2,000 NIC writes, 4,000 edges).

**At the design target the object edit dominates.** The two PUTs that move 2,000 workloads took 6.2 s alone and 18.8 to 20.2 s with four Editors at once; one of four failed with HTTP 500 after a `Query read timeout`. A likely cause is `workloadCatalog` in `packages/db/src/managed-asg.ts`, which matches every observed interface against every Zone; this was not profiled. That cost is outside the member-step planner and needs its own issue before the 2 s target can hold for such a Change set. The Preview shows its computing state for any Change set until the summary is ready, so above the target the Editor sees progress, as above 200 Managed NSGs.

## Limits

* Windows numbers are not Mac numbers; the Mac run decides the p95.
* The engine benchmark's rule sets are synthetic. Real rule sets cost more per check, not more checks per class.
* A Change set whose interfaces all differ (every interface in another subnet or with its own ASG set) gets no grouping and keeps the old cost.
