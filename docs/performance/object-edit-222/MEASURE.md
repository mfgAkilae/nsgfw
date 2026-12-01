# Issue 222 object edits at scale

In the Full Estate of [issue 209](../member-steps-209/MEASURE.md) (20,002 Zones, 10,000 Rules, 10,000 Objects), an Editor moves 2,000 network interfaces from the Managed ASG `blue` to `green` with two object PUTs: `blue` loses the app tier, `green` gains it. #209 measured 6.2 s for both PUTs with one Editor and 19 to 20 s with four, and one PUT ended in HTTP 500 `Query read timeout`. This page records the profile, the fix and the measurement before and after.

## Budget

The Rule write budget of #212 is the #128 Rule PUT: p95 0.84 s per Editor in a 20-Editor burst. This page takes **0.84 s per object PUT for one Editor** as the budget and reports both PUTs of the move separately. A Rule PUT on the same estate and host takes 0.23 to 0.26 s at p50 (probe below).

## Profile

Windows developer host (Endorian), Node 25.4, PostgreSQL 17 in Docker, base `9a8ec9df`. `node --cpu-prof` on the API of one single-Editor wave; the two PUTs took 3.95 s together, of which the API thread was busy for 3.31 s. SQL waits made up most of the rest. Inclusive CPU time over both PUTs:

| Cost | ms | Scales with |
| --- | ---: | --- |
| `validateRuleBase` in `prepareObject` | 1,321 | Zones + Objects + Rules |
| of which `parseCidr` | 1,040 | Zone prefixes |
| of which `ipaddr.IPv6.parse` | 932 | Zone prefixes |
| Audit Zone filter of the object PUT (`rule-edits.ts`) | 497 | Zones × moved interfaces |
| `workloadCatalog` (green PUT only) | 504 | Zones × observed interfaces |
| `editScopes` (`resolveCoverage`) | 228 | Zones |
| pg row parsing (fresh Rule base read) | 178 | Rule base rows |
| Garbage collection | 160 | |

**The dominant cost is the full Rule base validation of every object PUT.** `ipaddr.parseCIDR` tries IPv6 first and throws for every IPv4 prefix. `networkPrefix` and `zoneSchema` call it two to three times per Zone prefix, so each PUT threw more than 40,000 exceptions. `workloadCatalog`, the suspect of #209, and the Audit Zone filter of the same PUT, both Zones × interfaces, together made up 30 %.

Single statements of the PUT, from `auto_explain` (`ANALYZE, BUFFERS`):

* The Rule base read (`baseline`, 50,010 rows) took 178 ms. The scan takes 6 ms, but the sort by kind and id spills 12.8 MB to disk (`external merge`, default `work_mem`).
* The draft facts (`pinnedWorkspaceFacts`, `with legacy as …`) took 83 to 90 ms with a temp spill of 1,345 blocks.
* The catalog query of `workloadCatalog` took under 20 ms.

The HTTP 500 is the client-side `query_timeout` of 4 s in `openDatabase`. While four Editors' PUTs keep the event loop busy, pg cannot read a finished response in time. It is not a PostgreSQL `statement_timeout`.

## Fix

* `parseCidr` (`packages/model/src/ip-literal.ts`) parses a prefix without a colon as IPv4 directly. A string without a colon is never IPv6 for ipaddr.js, so the result is the same; an invalid string still gets the combined ipaddr error.
* `workloadCatalog` reads the observations and passes them to `catalogOf`, which indexes the Zones by subnet once. Matching an interface costs its own addresses, not every Zone. Zone names keep Zone order.
* The object PUT collects the subnets of the moved workloads into a set for its Audit Zone filter.
* The object PUT reads the published Rule base through the retained reader, as the Rule PUT and the workspace GET already did. Its copy of the arrays keeps `applyObject` off the retained base.
* `prepareObject` validates with `validateRuleBaseReusingFrozenZones` (`packages/model/src/index.ts`). It remembers, by identity, Zones that are deeply frozen and that `zoneSchema` parses unchanged. When every Zone of the input is such a Zone, it skips the Zone parse and keeps the reference checks. Otherwise, for example with a Zone onboarded in the draft, it parses the whole Rule base as `validateRuleBase` does. The gate and the unchecked schema stay inside the model package, so no caller can hand it Zones that were never parsed.
* `readableWorkload` became `workloadReader`, which indexes the Zones once per call site. For an Editor without instance scope, the object PUT, the workspace response, Version visibility and Conflict visibility searched every Zone per workload address. The harness Editors have instance scope, so this part is not in the numbers below.

## Equivalence

* `packages/db/test/workload-catalog.unit.test.ts` compares `catalogOf` with the original code (`packages/db/test/reference/workload-catalog.ts`) on three fixtures of up to 1,500 interfaces per Environment and 2,500 Zones: two Environments, four peered VNets each, one VNet in a subscription outside its Environment, prefixes reused across VNets, IPv6 subnets, interfaces without IP configuration, with several configurations in one or two subnets, in an unknown subnet, in a scale set, private endpoints with present and missing interfaces, IDs in other letter case, several Zones per subnet and Zones on unobserved subnets. Candidates, occupied ASGs and ASGs are compared in order. A second test pins Zone order for an interface in two subnets, and a third compares `workloadReader` with the original `readableWorkload` for five access sets.
* `packages/model/test/checked-zones.unit.test.ts` compares `parseCidr` with `ipaddr.parseCIDR` on 528 strings, valid and invalid, IPv4 and IPv6, error messages included. It also compares `validateRuleBaseReusingFrozenZones` on frozen Zones with `validateRuleBase` on 400 random Rule bases with invalid prefixes, addresses, workloads, unknown references, duplicate names and unknown fields, and checks that none of them runs the full `ruleBaseSchema` parse. A writable Zone, a Zone `zoneSchema` rejects and a Zone it changes with a default each force the full parse.
* `packages/db/test/object-validation.unit.test.ts` runs seven object edits on frozen and on writable Zones, including a Zone with a misaligned prefix, a Zone that gains a default and duplicate Zone names. The results are identical. A second test spies on `ruleBaseSchema.safeParse`: object edits on frozen Zones never call it, and one writable Zone from a Zone operation in the draft makes the next edit call it. With the gate forced to `false`, that test and the 400-base test above fail.

## Measurement

Same host. `seed2000` is the #209 seed (`member-setup.mjs full 2000 strict`); each run starts from a copy. Before is base `9a8ec9df`, after is this change (without `workloadReader`, which returns at once for these instance-scoped Editors). Times in ms.

### One Editor, warm API (`object-probe.mjs 2000 10`)

Ten rounds, each a Rule create by a fresh Editor, then both object PUTs by another fresh Editor, each waiting for its Preview. p95 of ten samples is the maximum.

| PUT | before p50 | before p95 | after p50 | after p95 |
| --- | ---: | ---: | ---: | ---: |
| Rule create (reference) | 229 | 1,597 | 264 | 659 |
| blue, 2,000 interfaces leave | 1,335 | 1,654 | 485 | 1,149 |
| green, 2,000 interfaces join | 1,972 | 2,346 | 542 | 587 |

A second after run with statement logging gave 327 to 670 ms for blue and 367 to 1,181 ms for green (the 1,181 in its first round). During that run the PostgreSQL log shows `commit` statements of 0.25 to 2.8 s on the API and Preview worker connections while the Preview workers write their artifacts. The outliers above 0.84 s fall into that time; the CPU profile of the PUT shows no such spread, so they are most likely Docker Desktop I/O.

### Waves (`object-wave.sh`, `object-client.mjs`)

As the #209 wave: Editors start together after 15 s idle; the first PUT is the first object edit of a fresh API process. Three waves each.

| Editors | | blue PUT p95 | green PUT p95 | Failed | Edit→ready p95 |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | before | 1,547 / 4,127 / 1,930 | 1,921 / 2,771 / 2,119 | 0 | 9,776 / 12,468 / 10,496 |
| 1 | after | 826 / 904 / 794 | 627 / 629 / 634 | 0 | 6,953 / 6,542 / 7,154 |
| 4 | before | 5,287 / 9,330 / 6,134 | 8,189 / 9,448 / 8,522 | 0 | 16,621 / 22,230 / 17,222 |
| 4 | after | 2,066 / 1,840 / 2,445 | 3,126 / 2,395 / 1,799 | 0 | 13,828 / 11,422 / 13,559 |

A further before wave with four Editors on a freshly seeded cluster (`member-steps-209` harness) failed two of four green PUTs with HTTP 500 `Query read timeout` after 12.4 s; the other two Editors needed 14.1 s for both PUTs. No after wave failed.

The first object PUT after a new published Version checks each Zone once against `zoneSchema` (about 145 ms profiled at 20,002 Zones) and reads the Rule base, which explains the higher blue PUT of the single-Editor waves. With four Editors, eight PUTs and four Preview workers share the API process. No PUT failed, but the green PUT reached 3.1 s at p95 in one wave, close to the 4 s `query_timeout`.

**Result.** For one Editor, an object PUT that moves 2,000 interfaces takes 0.49 to 0.54 s at p50, within the 0.84 s budget. p95 does not reliably meet it: up to 1.15 s in the probe and 0.79 to 0.90 s for the blue PUT in the waves. The first object PUT after a new Version takes 0.8 to 0.9 s. The outliers coincide with slow commits under Docker Desktop; that they are caused by them is an assumption, not proven. Four Editors no longer hit the timeout in these waves, but their p95 of up to 3.1 s leaves little margin. Edit→ready stays above the 2 s target, because the Preview after the PUTs takes 5 to 6 s at this size (#209).

### Mac (main `d74739a7`)

Apple M3 Max (14 cores, 36 GiB), macOS 27.2, Node 24.22, PostgreSQL 17.12 in colima (6 CPUs, 8 GiB, virtiofs), the same seed and scripts as above. Times in ms.

| PUT | probe p50 | probe p95 | wave, 1 Editor | wave, 4 Editors (max of 4) |
| --- | ---: | ---: | ---: | ---: |
| Rule create (reference) | 146 | 312 | | |
| blue, 2,000 interfaces leave | 257 | 353 | 482 | 931 |
| green, 2,000 interfaces join | 289 | 298 | 365 | 914 |

The first object PUT after a new Version or a fresh API process took 353 ms in the probe and 482 ms in the wave, against 0.8 to 0.9 s on Windows. The PostgreSQL log (`log_min_duration_statement = 250`) shows no slow commit in any measured window, and no statement of 250 ms or more during the probe. Every Preview ended ready; no PUT failed. Edit→ready was 2.5 s with one Editor and 3.8 to 4.9 s with four.

**Result on the Mac.** One Editor's object PUT that moves 2,000 interfaces stays within the 0.84 s budget at p95 (353 ms blue, 298 ms green). That the Windows outliers come from Docker Desktop I/O is consistent with this run but not proven, because host and container runtime both differ. With four Editors the PUTs reach 0.91 to 0.93 s; the budget is per Editor, and the API process, four Preview workers and PostgreSQL share six CPUs there.

### Remaining costs

Per object PUT: `node --cpu-prof` over four probe rounds after the fix, per object PUT: `editScopes` about 100 ms (two `resolveCoverage` over all Zones, before and after the edit), `validateRuleBaseReusingFrozenZones` 40 ms, response serialization about 40 ms, `workloadCatalog` about 12 ms on the green PUT. SQL: the draft facts query (83 to 90 ms) and short statements. A Rule PUT reuses a cached `publishedEditScopeResolver`; the object PUT cannot, because its base differs from the published one.

Outside the object PUT, both not changed here:

* The Drift poll (`memberZones` in `member-drift.ts`) scales with Zones × drifted interfaces.
* `seedAdoptedAsgs` runs two statements and a `target.members.find` per adopted member.

## Other callers

* **Preview worker**: does not call `workloadCatalog`. It matches draft Zone operations against Deployed subnets, which is small. `previewRuleBase` parses the Rule base once per retained base and gains from `parseCidr`.
* **`seedAdoptedAsgs`** (`deployment-members.ts`): calls `workloadCatalog` when a Deployment adopts an ASG in place and gains from the index. Per adopted member it still searches all target members (`target.members.find`, members²) and runs two statements; 2,000 members mean 4,000 round trips at Commit. Not changed.
* **Inventory Adopt** (`inventory-adopt.ts`, `member-adopt.ts`): no `workloadCatalog` and no Zones × interfaces loop. Not changed.
* **Drift poll and Drift views** (`drift.ts`, `member-drift.ts`): `driftZones` → `memberZones` filters every Zone for each membership Drift row and tests each interface address against the Zone prefixes. With 2,000 drifted interfaces in the Full Estate that is Zones × interfaces again, in the poll's Audit record and in the Drift lists. It gains from `parseCidr`, but a Zone index by Environment and VNet would need its own change and test. Not changed.

## Reproduce

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm exec tsc -b
corepack pnpm --filter @nsgfw/web run bundle
bash docs/performance/object-edit-222/repro/prepare.sh docs/performance/object-edit-222/repro "$PWD"
docker run -d --name nsgfw222-bench -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:55494:5432 postgres:17
export PSQL="docker exec -i nsgfw222-bench psql -U postgres -d postgres" NSGFW_PREVIEW_WORKERS=4
$PSQL -c "create database seed2000"
DATABASE_URL=postgresql://postgres@127.0.0.1:55494/seed2000 \
  node apps/server/dist/bench/member-setup.mjs full 2000 strict
for editors in 1 4; do
  bash docs/performance/object-edit-222/repro/object-wave.sh out/e$editors \
    postgresql://postgres@127.0.0.1:55494 seed2000 2000 $editors
done
$PSQL -c "drop database if exists bench with (force)" -c "create database bench template seed2000"
BENCH_WEB_ROOT=$PWD/apps/web/dist DATABASE_URL=postgresql://postgres@127.0.0.1:55494/bench \
  node apps/server/dist/bench/object-probe.mjs 2000 10
```

`object-wave.sh` passes further arguments to node, for example `--cpu-prof --cpu-prof-dir=prof`; the forked API inherits them.

## Limits

* Windows numbers are not Mac numbers, and Docker Desktop adds commit latency; the Mac run above decides p95.
* Ten probe rounds and three waves per row are few samples; the Mac run had one wave per Editor count.
* Editors without instance scope were not measured. Their object PUT also runs `workloadReader`.
