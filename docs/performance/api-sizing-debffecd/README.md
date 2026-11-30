# Windows API sizing on #198

On commit `debffecdea04f297189e94a4c0086558c2ec6f40`, increasing the single API from 2 to 6 vCPU and PostgreSQL from 2 to 4 vCPU reduced observed edit-to-ready p95 by 3.606 s (21.2%). The larger configuration took **13.436 s** against a **2 s SLO**. One cold API and fresh database per configuration served 20 independent concurrent Editors. Each Editor submitted one normal authenticated Rule PUT affecting one NSG. All 40 persisted full Artifacts passed their content checks.

| Timing, nearest rank | 2 API / 2 PG | 6 API / 4 PG |
| --- | ---: | ---: |
| Full PUT p50 / p95, including client JSON decoding | 1.499 / 2.208 s | 1.350 / 2.081 s |
| Edit to ready summary p50 / p95 | 13.669 / 17.042 s | 9.928 / 13.436 s |
| PUT return to ready summary p95, paired per Editor | 14.911 s | 11.355 s |
| Burst start to first Worker dispatch per Editor, p95 | 16.189 s | 12.643 s |
| Write admission wait p95 | 1.429 s | 1.243 s |
| Write slot hold p95 | 550 ms | 570 ms |
| Write-slot release to response write p95, wall / main-thread CPU | 65 / 20 ms | 20 / 20 ms |
| Response write to server finish p95 | 408 ms | 325 ms |
| Client errors / deadlines | 0 / 0 | 0 / 0 |

The PUT returned about 11.97 MB. Each Editor's response length matched across configurations. Ready time ends when the client observes the ready summary. The client then fetched the persisted Artifact for each distinct Change Set and verified the edit, Revision, NSG, outbound allow Rule and destination. Neither runner exit code was zero because both waves missed the latency SLO.

## Where the burst spent its time

| Timed wave | 2 API / 2 PG | 6 API / 4 PG |
| --- | ---: | ---: |
| Deployed full reads / standalone signatures | 4 / 16 | 5 / 15 |
| Full-read rows / total SQL executor time | 160,000 / 2.677 s | 200,000 / 1.718 s |
| Signature rows / total SQL executor time | 16 / 2.328 s | 15 / 1.075 s |
| Runtime SQL statement timeouts | 0 | 0 |
| Claim polls / granted / repeated claims for the same Revision | 31 / 20 / 0 | 44 / 20 / 0 |
| Lease renew calls / affected rows | 316 / 314 | 265 / 261 |
| Release calls / affected rows | 2 / 0 | 4 / 0 |
| Successful Artifact inserts | 20 | 20 |
| Worker threads seen / peak concurrent dispatch-to-persist intervals | 4 / 2 | 5 / 2 |
| Worker load p50 / p95 | 96 / 2,655 ms | 88 / 1,666 ms |
| Engine computation p50 / p95, wall | 568 / 901 ms | 485 / 639 ms |
| Worker load / materialization / Engine, summed wall | 12.661 / 3.318 / 11.874 s | 9.212 / 2.825 / 10.085 s |
| Engine, summed thread CPU | 9.246 s | 10.040 s |

The two Worker slots limited the larger wave even after the database queries sped up. The 19 least CPU-intensive Engine computations consumed 9.364 thread-CPU seconds. Serving that observed work through two slots alone requires at least 4.682 s, before loading inputs, persisting Artifacts or returning responses. PostgreSQL still contributed to service time, particularly on cold loads. One paired wave changes both CPU quotas and cannot quantify their individual effects.

Worker thread IDs changed during both waves. All 20 distinct Revisions received exactly one claim and one persisted Artifact in each. Two baseline renewals and four larger-arm renewals affected zero rows. The subsequent release SQL also affected zero rows. Four final Worker acknowledgement markers were absent from the larger arm's diagnostic stream. Every claim has measured load, materialization, Engine and entry-to-persistence markers. The JSON includes sample counts for the final acknowledgement when interpreting the optional persist-to-ack timings.

## Resource evidence

| Resource | 2 API / 2 PG | 6 API / 4 PG |
| --- | ---: | ---: |
| API / PG timed CPU seconds | 29.75 / 27.47 | 34.89 / 28.19 |
| API / PG mean cores during the wave | 1.72 / 1.58 | 2.31 / 1.87 |
| API throttled periods / total | 103 / 173 | 0 / 151 |
| PG throttled periods / total | 77 / 174 | 7 / 151 |
| API / PG throttled seconds | 11.38 / 26.59 | 0 / 0.45 |
| API Node peak RSS | 2,106 MiB | 2,019 MiB |
| API / PG cgroup peak | 2,112 / 879 MiB | 2,026 / 784 MiB |
| Windows CPU, one-second mean (range) | 38.2% (25.5–51.6%) | 53.3% (33.0–81.0%) |
| Docker VM non-idle CPU during the wave | 16.3% | 28.8% |

The API and PostgreSQL each retained a 4 GiB memory limit. The client used 2 vCPU / 3 GiB, and the Seed ran separately at 2 vCPU / 6 GiB. All cgroups had zero swap and zero OOM events. CPU deltas bracket the timed client burst, excluding the Seed and post-wave Artifact reads. RSS and cgroup peaks cover the process or container lifetime. PostgreSQL data used tmpfs. The baseline kernel denied the per-process PostgreSQL RSS probe. After the larger wave, 17 PostgreSQL processes summed to 93.3 MiB PSS. [Resource limits, samples, SQL counters, stage timings and raw-log checksums](evidence.json).

Windows and Docker exposed 32 logical CPUs on a 16-core Ryzen 9 9950X3D. Docker had 121.7 GiB RAM. Early Windows samples during the baseline Seed reached 79% CPU, so the larger wave capped the three simultaneously active containers at a combined 12 vCPU. Background host load varied between waves. The recorded minima across both runs exceeded 116 GiB available physical RAM on Windows, 112 GiB available in the VM, 65 GiB commit headroom and 27 GiB free on C:. Each isolated wave acquired and released the existing Windows Heavy file lock. Container, network and volume checks found no resources for either run, and the lock was reacquired and released afterward.

The result supports stopping the sizing screen at one NSG. The 200- and 201-NSG cases and a 300-sample acceptance run remain untested here.

## Reproduce the screen

Prepare this evidence directory's runner from the scratch branch. Build the API image from an archive of the exact #198 commit. The [offline Dockerfile](Dockerfile.offline) reused the local dependency store from image `29e56aea9541` with the same frozen lockfile, replaced the donor's source and compiled the archived commit using Docker build network mode `none`. Both arms used the same immutable API image and PostgreSQL image recorded in the JSON. The test network is internal. The product retains its default Worker slots, admission settings and 3 s runtime statement timeout.

```powershell
python docs/performance/api-sizing-debffecd/prepare.py E:/fresh-sizing
$image = 'sha256:e40797b4c635b685cf5111438ca8a44ecfba51ff514d7bce3f43d61ff6218551'
python E:/fresh-sizing/runner/run.py full $image baseline
python E:/fresh-sizing/runner/run.py full $image larger
```

The preparation script extends the archived Full Estate harness for 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. Its mounted Node preloaders record timings in the API and Worker threads. Its out-of-band fixture counters read cgroups and PostgreSQL statement deltas. The original REST request, polling and full Artifact assertions run in both arms. The reproduced harness modules matched the [recorded SHA-256 digests](harness-hashes.json).
