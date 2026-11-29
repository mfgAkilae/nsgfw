# Issue 128 post-fix Preview load on Windows

The application image was built from Git tree `b3da5337334c013ee3bc0ee2bf9d7ce91a7be920`, produced by `git merge-tree --write-tree 7415a181 ac2ce0c2`. The benchmark mounts the harness from `6c92c41e` read-only. The Acceptance Client Git blob is `ff1bae59c3599901a6c89f4db01ada5adffd8d25`. The only harness change is the replacement [setup.mjs](setup.mjs), which runs the normal database Recovery check with a deterministic local fixture before publishing the seed Version. No provider connection takes place.

## Protocol

- Native Windows Docker CLI used the local `desktop-linux` Engine. Its VM reported 32 CPUs and 121.7 GiB of memory. Before building, Windows reported 59.4 GiB free physical memory, 17.1 GiB free on C: and 1.08 TiB free on E:. Source, harness and exported logs lived on E:. Docker retained its existing storage configuration. Other containers were present on the shared Engine.
- The run used an internal Docker network with no published ports and one disposable database on a 2 GiB tmpfs. The Full Estate caps match `isolated.sh`: PostgreSQL 2 CPU / 4 GiB, seed 2 CPU / 6 GiB, API 2 CPU / 4 GiB and client 2 CPU / 3 GiB. The seed exits before the API starts. Each container has a read-only root, a 160-PID limit and swap capped at its memory limit.
- The 204-Zone pilot accepted all 60 response and artifact assertions, including pending responses from all 20 editors at 201 NSGs. The pilot p95 was 4.468 s at 1 NSG, 4.777 s at 200 NSGs and 3.880 s at 201 NSGs. The two 2 s targets missed. An earlier pilot launch failed before PostgreSQL started because Docker's local logger required compression to be disabled with one retained file. The private container and network were removed.
- The Full Estate fixture contains 20,000 Zones, 10,000 Rules and 10,000 Objects. The Acceptance Client measures five waves of 20 concurrent Editors per NSG count. It times edit submission through a ready summary, then verifies the corresponding persisted Preview artifact. Failed samples count as infinite for nearest-rank percentiles. Per-wave PostgreSQL statement statistics, per-container cgroup counters and host headroom are recorded alongside the observations.
- This measures API Preview including its internal worker threads. A standalone Commit or Deployment worker and its sizing are outside the measured flow. This run's host and container envelope differ from the earlier GitHub-hosted run. The results are observations for this Windows host and do not establish a causal A/B comparison.

## Reproduction

Build the exact Git tree from a clean `git archive`. Place the unchanged archived benchmark at `harness/apps/server/bench` beside [run.py](run.py), then overlay the linked setup module. Use `python run.py pilot IMAGE` to validate the harness. The full command is `python run.py full IMAGE`. Each run gets an independent output directory. [summarize.py](summarize.py) and [resources.py](resources.py) read that directory. The runner uses bounded temporary Docker logs and exports them before disposing of its containers.
## Full Estate result

The only Full Estate run completed all 15 waves with 300 distinct samples. The client exited 1 because all three acceptance cases failed.

| Affected NSGs | Verified artifacts | PUT HTTP 500 | Client deadlines | p50 | p95 | Pending observed |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 54 / 100 | 46 | 0 | 17.344 s | unbounded | 54 |
| 200 | 52 / 100 | 48 | 0 | 17.552 s | unbounded | 52 |
| 201 | 50 / 100 | 50 | 0 | 17.295 s | unbounded | 50 |

Every verified 201-NSG sample observed Computing before ready. The other 50 failed at the Rule PUT and never reached polling. Successful samples alone had p50 values of 11.973 s, 12.075 s and 11.311 s, and p95 values of 17.545 s, 17.552 s and 16.724 s respectively. These success-only percentiles are supplemental and exclude failures.

The 144 HTTP failures all came from PUT /api/rules/:id. The application returned an empty 500 body. PostgreSQL logged zero ERROR, FATAL or PANIC entries. The HTTP error handler suppresses the exception from the response, and the captured logs do not establish the cause. The client recorded PostgreSQL statement deltas for each wave.

| Container | Lifetime cgroup memory peak | Highest sampled average CPU cores | Cumulative CPU seconds |
| --- | ---: | ---: | ---: |
| PostgreSQL | 903.0 MiB | 1.43 | 324.80 |
| Seed | 440.8 MiB | 0.15 | 4.91 |
| API | 2744.2 MiB | ~2.0 | 491.70 |
| Client | 407.1 MiB | 0.35 | 50.53 |

CPU peaks are averages between sequential samples with whole-second timestamps. Short spikes can be missed, especially during seed. API accrued 145.42 cgroup throttled seconds and PostgreSQL 13.78. All four cgroups reported zero OOM events and zero OOM kills. Docker reported OOMKilled=false for all roles. Cleanup removed all four containers and the internal network.

Raw output and verified derivations are in [Full Estate](full-757af353/) and [Pilot](pilot-5719a874/). The [build result](build-result.txt) records image creation. Both run directories include the local image IDs and cgroup configuration. The Full Estate result rules out the tested API configuration for the stated acceptance criteria on this host.

Lowest sampled Full Estate headroom was 54.9 GiB free Windows RAM, 113.3 GiB available VM RAM, 15.6 GiB free on C: and 1.08 TiB free on E:. The archived PostgreSQL logs remove trailing whitespace from blank timestamped messages.
