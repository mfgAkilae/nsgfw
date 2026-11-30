# #128 Windows API sizing and Preview boundary

The Full Estate runs used **20,000 Zones, 10,000 Rules and 10,000 Objects** and one wave of 20 concurrent Editors per size. Each Editor used authenticated REST to obtain its edit token, submit a Rule edit, poll the current Revision and retrieve the persisted artifact. The published client asserted ownership, distinct Change sets, Revision 1, a ready summary with positive steps and the exact affected NSGs, then checked artifact identity, NSGs and allowed destination. All 201-NSG samples had to observe Computing before ready. The exit code reflects the original latency SLO and artifact checks together.

## Current product baseline

Both topologies used product commit `cd41f5e21d5c4f520825ca3e2f9243e93f374920`, tree `c76a96d420ccfb2ccfb7f0c9046cacc18b724676`, and local application image `sha256:417647ad2c4494f0f8020be6fcb3f6c9af0b2c3fcaaae5361fae5a53ff83949d`. Docker Desktop reported 32 vCPUs, 130,665,095,168 bytes of VM memory, and cgroup v2. The initial run had 164,619 MiB available Windows memory, 106.60 GiB free commit, 35.95 GiB on C:, and 1,108.79 GiB on E:.

| Affected NSGs | p95 target | One API edit p95 | One API ready p95 | Two APIs edit p95 | Two APIs ready p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2 s | 2.798 s | 25.442 s | 3.073 s | 22.381 s |
| 200 | 2 s | 2.605 s | 24.213 s | 1.949 s | 23.560 s |
| 201 | 60 s | 2.869 s | 21.696 s | 2.369 s | 15.833 s |

All 60 artifacts passed in each topology with zero HTTP errors or client deadlines. At 201 NSGs all 20 Editors per wave observed Computing and both bounded waves met 60 s. The 1- and 200-NSG cases missed 2 s. Each run executed 60 samples and exited 1 on the SLO. A single wave per case is a bounded observation.

| Topology / cgroup | CPU cap | Memory cap | cgroup peak (MiB) | Node max RSS (MiB) | CPU seconds | Throttled periods | Throttled seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| One API | 2 | 4 GiB | 2,495.67 | 2,473.34 | 133.421 | 473 / 916 | 54.712 |
| PostgreSQL for one API | 2 | 4 GiB | 888.50 | | 208.864 | 414 / 1,811 | 131.322 |
| API 1 of two | 2 | 4 GiB | 1,768.05 | 1,758.34 | 87.372 | 221 / 887 | 20.958 |
| API 2 of two | 2 | 4 GiB | 1,738.22 | 1,738.24 | 86.091 | 207 / 852 | 23.147 |
| PostgreSQL for two APIs | 2 | 4 GiB | 943.45 | | 201.535 | 500 / 1,720 | 380.649 |

The PostgreSQL cgroup time includes migration and Seed. The API times cover its full container lifetime through cgroup capture. The two APIs had 4 vCPU and 8 GiB aggregate cap and used 173.463 CPU seconds. The sum of their independent peaks was 3,506.27 MiB, an upper bound on their simultaneous peak. Linux `getrusage` measures the Node process, including its worker threads. Cgroup accounting measures all processes and charged memory. PostgreSQL and both APIs had swap disabled, no memory-cap hits, no OOM, and no OOM kills.

The single-replica run made 20 full Deployed State reads in each wave, using 9.691 s, 10.426 s and 9.619 s of cumulative SQL execution. With two replicas and the same shared PostgreSQL cap, the same reads consumed 19.146 s, 16.299 s and 13.759 s. These executions can overlap, and the totals exclude client transport and decoding. Periodic activity observations showed up to 9 active backends without a reported wait and 5 idle-in-transaction backends waiting on ClientRead with one API, versus 13 in both categories with two APIs. The samples also observed one BufFileRead with one API. They do not determine how much each wait contributed to latency.

## Reproduce

Build the standard application image from the exact clean product tree. Prepare the bounded harness from a Git checkout that has both `origin/perf/128-dedicated-runner` and `origin/t3/windows-full-estate-evidence`. [prepare.py](prepare.py) copies the published Windows runner and Recovery fixture at `d62d5302`, the REST client and API harness at `6c92c41e`, and the statement collector at `1e9ae2a0`. The client runs one wave per size with its original checks and timing. The runner records enforced cgroup caps and PostgreSQL activity, uses the existing Windows Heavy lock, and stops the API gracefully to record Node max RSS. The statement collector also keeps the full and reduced Deployed State reads when they fall outside the top three.

Use an unused output location on E:, and recheck physical memory, commit, VM memory and drive space. This run used a 24 GiB available memory and commit floor for one replica and 28 GiB for two. Both used a 12 GiB floor on C: and E:. The two-replica run had ten Editors pinned to each API by alternating editor index. Both APIs used the same disposable database. Neither topology publishes ports or connects to a provider. PostgreSQL, API, Seed and client retain the published limits, including a 2 GiB database tmpfs, 2 vCPU / 6 GiB for Seed and 2 vCPU / 3 GiB for the client. Seed exits before the APIs start.

```powershell
python docs/performance/preview-windows-cd41f5e2/prepare.py E:/preview-one
python E:/preview-one/run.py full sha256:<verified-image-id>
python docs/performance/preview-windows-cd41f5e2/prepare.py E:/preview-two --two-replicas
$env:BENCH_API_REPLICAS = "2"
python E:/preview-two/run.py full sha256:<verified-image-id>
Remove-Item Env:BENCH_API_REPLICAS
```

The raw Windows logs remain under `E:/nsgfw-128-api-cd41f5e2-20261130T014346Z`. The [structured evidence](evidence.json) preserves the per-Editor timings, SQL deltas and resource counters. The runner removed the test containers and networks after each wave series.

## Preview worker snapshot candidate

The worker can retain one frozen copy of the tenant's deployed rows for 60 seconds. It checks a bounded, ordered list of visible heap tuple identities in the same repeatable-read transaction as the draft. The key includes the tenant, database, role, PostgreSQL startup, relation and file identity, and XID epoch. Each visible raw `xmin` must precede the snapshot's oldest active XID in that epoch. A frozen tuple can retain a raw `xmin` from a previous epoch, so the additional age check prevents reuse of a newer tuple that later receives the same numeric XID and location. Outside the guarded path the reader performs the full read. Peering is read for every draft. Approval, Commit and the retained Preview's Role projection keep their existing paths.

The 64 MiB exploratory budget accepted all artifacts and still made all 60 full reads. A separate isolated fixture probe counted 40,000 rows, 37,732,507 bytes as JSON and 94,825,044 weighted retention units before the tuple key. The candidate sets a 96 MiB estimated limit per worker and checks measured cgroup peaks under the original 2 vCPU / 4 GiB API cap.

The differential test compares retained and fresh observations inside the same transaction. It covers a concurrent writer's Commit between two different snapshots, same-ID delete/reinsert, tenant ownership changes, fresh peering, and restricted grants including revocation. `VACUUM FULL` changes the storage identity and forces a miss. `VACUUM FREEZE` preserves the raw tuple identity and still returns the same rows. A separate transaction with an older active XID forces the fresh read when a newer row is already visible, then permits retention after that transaction ends. A read-committed transaction also uses the fresh read. The differential test and five existing database tests passed. TypeScript, the web bundle and scoped ESLint also passed.

The candidate runs with `BENCH_WARM_PROBE=1`. Before starting the API, the runner invokes the shipped snapshot reader in a separate capped container against the seeded database. It allows the waves to start only if the cold read issues one full SELECT and the warm follow-up issues zero, with one tuple projection each and the same retained result. The API starts a new worker and a fresh in-process cache after the probe. The warm follow-up can affect PostgreSQL cache state, so the candidate's measured latency is an observation from this protocol.

The measured candidate commit is `c015a1eae975bacf11fdc51cf6852aa7c506194c`, application tree `e74ec1294c2ed230987f9d65ff8a6afe60365b0b`, and image `sha256:8ef94ceb07858b190648d918b1207e575a7631bc433ffb90a2036322cee3d13b`. The supplemental same-ID delete/reinsert and freeze assertions ran against that image's build stage as a read-only test overlay. The gated probe observed one cold full read and zero on the warm follow-up. Both loads checked the 40,000 tuple identities and returned the same retained rows.

| Affected NSGs | Candidate edit p95 | Candidate ready p95 | Full reads | Tuple projections |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 2.764 s | 22.519 s | 8 | 20 |
| 200 | 2.236 s | 14.798 s | 3 | 20 |
| 201 | 2.082 s | 11.760 s | 2 | 20 |

All 60 artifacts passed, with zero HTTP errors or timeouts. All 20 Editors at 201 NSGs observed Computing before ready, and its p95 met 60 s. The 1- and 200-NSG cases still missed 2 s. The runner exited 1 for those two misses. The candidate made 13 full reads versus 60 for the one-API baseline, with 6.008 s of cumulative SQL execution for full reads and 1.860 s for the 60 tuple projections. The baseline's full reads consumed 29.736 s of cumulative execution.

The candidate API cgroup peak was **1,990.80 MiB**, with Node max RSS of **1,985.63 MiB**, 100.654 CPU seconds and 354 of 721 periods throttled (36.360 throttled seconds). PostgreSQL peaked at 781.18 MiB and used 175.816 CPU seconds, including migration, Seed and the probe. It throttled in 214 of 1,708 periods (53.635 s). Both cgroups still had 2 vCPU / 4 GiB caps, zero swap, zero memory-cap hits and zero OOM events or kills. All three runs' Docker containers and networks were removed.

The measured 2 vCPU / 4 GiB API cap had memory headroom for these workloads. The remaining latency at 1 and 200 NSGs rules out claiming the Preview SLO under any tested topology. The candidate reduced repeated transfer and observed edit-to-ready p95. Its suite remained bounded at 60 samples and the final 300-sample acceptance run was deferred. The separate Deployment Worker sizing is covered by its own run.

## Correctness follow-up

The measurements above describe the historical candidate at `c015a1e`. The follow-up guards Preview reuse against active row-level security (RLS) on either resolved relation. It first locks the relations using the ordinary projection with zero rows, then checks active RLS for the current Role. With RLS active, it reads the ordinary projection without attempting a tuple signature. The cache key also carries the locked projection's relation OIDs, attribute numbers and parser-resolved type OIDs. This preserves fresh reads across replacements that leave both heap storage and tuple identities intact.

The PostgreSQL regression establishes a repeatable-read snapshot before committing policy or column DDL in a second connection. It checks both relations' AccessShare locks, statement-dependent RLS visibility for a non-owner, unchanged tuple identities after a rolled-back and then committed constant-default JSONB replacement, and a binary-compatible text-to-varchar change on the same heap. It verifies ordinary equality and a normal hit once the projection or policy is stable.

The retention estimate charges every own JSON object property name at two units per UTF-16 code unit, even if the same name appears in many objects. Array elements retain their per-value charge. A local fixture count gives 125,145,044 units for the 40,000 rows before the tuple key. The per-worker bound is 128 MiB of estimated units. The separate published Rule Base remains at 64 MiB, with 31,182,246 units for the fixture's Rule Base.

The probe-only path keeps the existing caps and fixture and exits after the cold read and warm follow-up. It starts no API container or Editor wave.

```powershell
python docs/performance/preview-windows-cd41f5e2/prepare.py E:/preview-correctness --warm-only
python E:/preview-correctness/run.py full sha256:<verified-image-id>
```

### Corrected Windows probe result

One isolated 40,000-row run exited zero on commit `d235d04b513df440642bc0b385bf87e3ec4c17cb`, tree `fab8006031883ae8c37436d50191df60daeacc02` and application image `sha256:7991075620d062c48b7dc23bee86d9d1e3a722fe5cd8d1d2f936be86d6256864`. The probe measured 125,145,044 estimated units for the retained rows before the key. The warm follow-up returned the same retained rows. PostgreSQL counted one full SELECT cold and zero warm, plus one tuple projection for each read.

The probe process ran at 2 vCPU and 4 GiB with no swap. Its cgroup peaked at 282,554,368 bytes (269.46 MiB) and recorded zero throttled periods, memory-cap hits or OOM events. The seed and PostgreSQL also recorded zero OOM events. The dedicated Docker network, containers and volumes were gone after exit. The runner did not start an API or client container. The corrected run establishes cache reuse and the retention estimate on this fixture. The historical API wave timings above remain measurements of their original images. [Probe evidence](corrected-probe.json)

## Ordered snapshot follow-up

The follow-up keeps the ordinary join and database ordering by `kind` and `resource_id`. It includes both effective sort collation OIDs in the projection metadata. Non-text sort types retain the ordinary query path. An eligible cold read transfers the rows once and derives its ordered signature from those same rows. A potential hit computes the ordered signature from its own resolved join and reuses the retained rows only when the two sequences agree.

Both reads check the participating table OIDs. One branch obtains tuple identities from the deployed heap parent and a second branch reads the selected deployed children with their ordinary fields. This keeps foreign children readable without requesting heap system columns from them. A selected child on either side prevents retention or reuse. This is based on the result of the read, since inheritance can become visible independently of the transaction's data snapshot. If an attachment occurs after a failed signature comparison, the full read returns the rows it actually sees and decides cache eligibility from them. A hit represents the ordinary join at the signature statement. Later statements evaluate inheritance again.

The PostgreSQL differential changes the sort collation while keeping the type, heap and tuple identities, then compares both reads. It also attaches a populated deployed-state child between a signature miss and its fill. The fill returns the child in ordinary order and keeps no retained copy. A separate case attaches an Environment child before a prospective hit. Both cases restore normal hits after detaching the child. A separate local file_fdw check verified the ordinary child result and bypassed retention.

### Ordered Windows probe result

The single 40,000-row probe exited zero on commit `355b9ac5f17d49923d5dcf8d1b8e3620ec565231`, tree `24d005e1f1bbb219186e1985ddaefd5dfec93ad8` and image `sha256:0770380d4e5d1ad4e5d80c4e882ef1372694b1218142fd023b627831dbabe3f0`. The corrected estimate measured 125,145,044 units for the rows before the key under the 128 MiB estimated per-worker bound. The probe returned the same retained rows on the warm follow-up. PostgreSQL recorded full reads of 1 cold and 0 warm, with standalone tuple projections of 0 cold and 1 warm. The cold full read captured its own ordered identities.

The probe process ran at the verified 2 vCPU / 4 GiB cap with zero swap. It peaked at 290,553,856 bytes (277.09 MiB) and recorded 1.258 CPU seconds, zero throttled periods and zero OOM. Seed and PostgreSQL also recorded zero OOM. The runner exited before any API or client container started. A separate Docker check found no containers, networks or named volumes for the run. The evidence covers cache reuse and resource limits for the isolated probe. The historical Wave timing and SLO results stay attributed to their original images. [Ordered probe evidence](ordered-probe.json)

## Search-path binding follow-up

The fast read now has one payload branch. It reads only the qualified heap parents captured during projection binding, and checks both actual table OIDs. In the same statement, the current unqualified names must still resolve to the captured OIDs. The inheritance-expanded join uses the same qualified names. It must select only those parent OIDs and have the same row count. This checks the relation origins at the actual read even when a different schema can shadow a locked parent. An incompatible or empty result uses the ordinary full read. Selected inherited rows also fall back to that read.

Two-session regressions rename a populated table into the leading schema after binding. The warm and cold cases cover both Deployed State and Environment. Each compares the ordered values with the ordinary read, checks the resolved namespace, and verifies that a stable binding can hit again after the rename. The 40,000-row measurements above remain attributed to their measured commits. This follow-up is covered by focused PostgreSQL tests.
