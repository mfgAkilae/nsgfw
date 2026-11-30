# Five Preview Worker slots on a six-vCPU API

The five-slot scratch implementation reduced edit-to-ready p95 from **13.436 s to 10.442 s** in a 20-Editor, one-NSG Full Estate burst. The 2 s SLO remains open. All 20 independent Change Sets passed the existing full persisted-Artifact checks. Each received exactly one claim and one insert. One wave ran on each configuration, with the previous six-vCPU run as the control. [Two-slot control and fixture](https://github.com/mfgAkilae/nsgfw/blob/cd27ef87a317b15f0e6ebfa39554c968afacc130/docs/performance/api-sizing-debffecd/README.md).

The scratch commit `a8c80045d710f580585f907614260f6e4baf7cfa` builds on #198 `debffecdea04f297189e94a4c0086558c2ec6f40`. API and combined roles read the explicit `NSGFW_PREVIEW_WORKER_SLOTS` environment variable via the server's existing startup config. It accepts integers 1 through 5. The default is 2 and the pool caps the effective count at Node's available parallelism. The independent Deployment Worker and migration roles ignore this setting. The only scheduling change is the slot array length.

## Client and Worker timings

| One burst, nearest-rank times | 2 slots | 5 slots |
| --- | ---: | ---: |
| Full PUT p50 / p95, through JSON decoding | 1.350 / 2.081 s | 1.363 / 2.167 s |
| Edit-to-ready p50 / p95 | 9.928 / 13.436 s | 7.438 / 10.442 s |
| PUT return to ready summary, per-Editor p95 | 11.355 s | 8.585 s |
| Burst start to first dispatch per Editor, p95 | 12.643 s | 8.701 s |
| Write admission / release-to-response-write p95 | 1.243 s / 20 ms | 1.361 s / 45 ms |
| Input load p95 | 1.666 s | 2.646 s |
| Materialization / Engine wall p95 | 442 / 639 ms | 719 / 848 ms |
| Persist start to acknowledgement p95 | 87 ms, 16 observed | 154 ms, 18 observed |
| Input load / Engine wall across all attempts | 9.212 / 10.085 s | 19.684 / 12.439 s |
| Persisted Artifacts / client errors / deadlines | 20 / 0 / 0 | 20 / 0 / 0 |

The original client, Seed, estate generator, SQL collector and PUT-stage probe were byte-identical. The authenticated PUT returned approximately 11.97 MB, with matching byte length for every Editor. The client checked successful Revision 1 and a ready summary, then fetched the persisted Artifact and checked the edited Rule, NSG, allowed outbound traffic and destination. This run added Worker read-path markers and a read-only PostgreSQL connection sampler. The client exited 1 due to the timing threshold.

## Warm Worker loss at completion

Five slots dispatched work concurrently, but nine separate Worker threads processed the 20 claims. Each new thread took the deployed full-read path once. Five renewals missed their row and the parent entered cancellation five times. All five release attempts affected zero rows, while all 20 Artifact inserts succeeded. For three cancellations the Worker trace also recorded a successful return from the insert within 1 ms of cancellation. Two cancellations occurred after persistence began and before the Worker emitted its return marker. No Revision was reclaimed.

The pool renews the active claim while the Worker publishes. Publication deletes the owned request in the same statement that inserts the Artifact. The renewal can therefore miss after publication and before the parent handles the Worker acknowledgement. The parent cancels the slot and terminates its Worker. Four later jobs started on replacement threads and repeated full reads, spending **6.011 s** in their input loaders in total. This is summed service time across overlapping slots. The next product investigation is how to retain a successfully finished Worker through this interleaving while preserving cancellation on supersession, lease loss and shutdown.

| Read-path evidence | 2 slots | 5 slots |
| --- | ---: | ---: |
| Deployed full reads / standalone signatures | 5 / 15 | 9 / 11 |
| Deployed full result rows / total executor time | 200,000 / 1.718 s | 360,000 / 5.044 s |
| Pinned fact result rows / total executor time | 900,010 / 2.409 s | 1,620,018 / 5.126 s |
| Signature executor time, summed | 1.075 s | 1.063 s |
| Claim polls / claims / repeated claims | 44 / 20 / 0 | 52 / 20 / 0 |
| Renew calls / affected rows | 265 / 261 | 434 / 429 |
| Release calls / affected rows | 4 / 0 | 5 / 0 |
| SQL statement timeouts with 3 s runtime setting | 0 | 0 |

In the candidate, whole-loader median was 2.176 s across the nine full-read attempts and 0.104 s across the eleven signature-only attempts. Within those loaders, the deployed full read itself took median 0.612 s and the signature read took 0.086 s. The 19 least CPU-intensive Engine calls consumed 10.939 thread-CPU seconds. At identical measured demand, five slots need at least 2.188 s for that Engine work alone.

## Capacity and limits

| Timed wave unless indicated | 2 slots | 5 slots |
| --- | ---: | ---: |
| API / PostgreSQL CPU cap | 6 / 4 vCPU | 6 / 4 vCPU |
| API / PostgreSQL memory cap | 4 / 4 GiB | 8 / 4 GiB |
| API / PostgreSQL mean cores | 2.31 / 1.87 | 4.33 / 2.39 |
| API / PostgreSQL CPU seconds | 34.89 / 28.19 | 49.09 / 27.07 |
| API throttled periods | 0 / 151 | 40 / 113 |
| PostgreSQL throttled periods | 7 / 151 | 33 / 114 |
| API Node lifetime peak RSS | 1.972 GiB | 2.787 GiB |
| API / PostgreSQL lifetime cgroup peaks | 1.979 / 0.766 GiB | 2.817 / 1.039 GiB |
| Mean Windows CPU / Docker VM non-idle CPU | 53.3% / 28.8% | 52.9% / 31.5% |

The fifth slot leaves one of the six CPU quotas available in principle for the HTTP thread and other API work. Slots share CPU scheduling. The control's 1.972 GiB Node RSS projected linearly to 4.93 GiB at five slots. The pilot allowed 8 GiB for cold loads and transient allocations. Both configurations kept the client at 2 vCPU / 3 GiB and the preceding Seed at 2 vCPU / 6 GiB. All cgroups had zero swap and zero OOM events. The larger API memory cap and different host time window limit causal attribution to slot count.

During the five-slot burst, 22 half-second observations saw at most 16 PostgreSQL client connections and 10 active at once. The server allowed 100 connections and reserved 3 for superusers. The observer excluded its own connection. No sample saw a lock wait and the database logged zero errors inside the timed window. The control collected only two in-window connection snapshots (13 and 11 sessions). [Per-Editor results, Worker traces, SQL counts, cgroup limits, connection pressure, host samples and raw-log digests](evidence.json).

## Verification and reproduction

The Windows Heavy lock serialized the candidate build, isolated wave and targeted PostgreSQL tests after the #192/#193 release checks. All benchmark and contract-test containers were removed. Checks for the wave's network and volumes were empty. The lock could be reacquired and released afterward.

The full build, changed-file ESLint and Prettier checks passed. The runtime unit suite passed 17 tests. Twelve PostgreSQL integration tests covered two API replicas with different limits, immutable Previews, stale claim fencing, lease-expiry recovery, deployed-state cache guards and shutdown during teardown. A separate deterministic test against the compiled pool held Workers active and observed exact shutdown releases for the two-slot default, a five-slot override limited to one CPU, and all five occupied slots. It also observed replacement of the stale claim and a stopped polling timer. [Pool lifecycle check](pool-lifecycle.mjs).

Build the candidate application from its exact commit using the control's offline Dockerfile and local dependency store. The setup script reconstructs the control harness from its evidence commit, supplies the configuration to the regular API path and installs the diagnostic probes. It requires that commit in the local Git object store. To reproduce on Windows after acquiring the machine's test slot:

```powershell
python docs/performance/preview-slots-a8c80045/prepare.py E:/fresh-five-slots
$image = 'sha256:4acb386a7ca52ccda148f6542a20383f9e6228addea42d8ade2e955760ab9290'
python E:/fresh-five-slots/runner/run.py full $image five
```

The reproduction check matched all 13 runner and harness scripts byte for byte. The screen ends here, with the 200/201-NSG and 300-sample acceptance runs still open.
