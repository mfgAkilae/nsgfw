# Preview worker reuse after publication

All five Preview workers stayed warm through the 20-Editor Full Estate burst. Each handled four Change Sets. Three renewals missed their request, the workers sent all 20 Acks, and the pool cancelled zero jobs. The client verified all 20 persisted Artifacts. Ready p95 was **10.175 s** against the 2 s target. One wave per build establishes the observed worker counts and leaves the latency effect uncertain. [Per-Editor results, claim traces, SQL and resource counters](evidence.json)

## Claim and Ack

Product commit `9bf743f2` starts at the historical evidence commit `34f9ea72`. Each dispatched claim carries a fresh four-byte shared cell. The worker marks its own publication pending immediately before the existing fenced write. It records the boolean returned by that write and clears the pending state on rejection or error. This covers the interval between the database commit and the worker receiving the result.

After a failed renew, the parent rechecks the active job identity. It cancels an inactive publisher immediately. For a pending or committed write, it holds the slot for the matching Ack and stops renewing that claim. The pool cancels on the first tick that observes a failed write or reaches the one-second deadline. Exit and shutdown retain their termination and release paths. The same-revision theft test demonstrates why checking for an Artifact alone is ambiguous. A different replica can publish the revision after reclaiming the lease.

## One cold-start screen

Both runs used five Preview slots, a fresh 20,000-Zone estate, one affected NSG per Editor and 20 concurrent Editors. The API had 6 vCPU and 8 GiB, PostgreSQL had 4 vCPU and 4 GiB, and the client had 2 vCPU and 3 GiB. All 13 runner and harness files matched byte for byte. The initial full PUT response matched the historical byte count for each Editor. After the timing window, the client checked each persisted Artifact for the edited Rule, expected NSG, allowed outbound traffic and destination. [Historical five-slot screen](../preview-slots-a8c80045/README.md)

| Observed metric | Historical | Fixed |
| --- | ---: | ---: |
| Claims / committed Artifacts | 20 / 20 | 20 / 20 |
| Successful finish returns / Ack sends observed in worker | 18 / 18 | 20 / 20 |
| Renew calls / misses | 434 / 5 | 417 / 3 |
| Pool cancellations / release calls / rows released | 5 / 5 / 0 | 0 / 0 / 0 |
| Claimed revisions repeated / worker retries | 0 / 0 | 0 / 0 |
| Distinct threads / cold loads / warm loads | 9 / 9 / 11 | 5 / 5 / 15 |
| PUT p50 / p95 | 1.363 / 2.167 s | 1.741 / 2.566 s |
| Edit-to-ready p50 / p95 | 7.438 / 10.442 s | 8.006 / 10.175 s |
| Burst start to first dispatch p95 | 8.701 s | 9.154 s |
| PUT return to ready p95 | 8.585 s | 7.548 s |
| Client errors / 90 s deadlines / over 2 s | 0 / 0 / 20 | 0 / 0 / 20 |

The fixed build saved four cold reads. The median rose by 568 ms and the p95 fell by 266 ms. All 20 Editors exceeded the 2 s target. The client exited 1 for that threshold.

| Resource measurement | Historical | Fixed |
| --- | ---: | ---: |
| API / PostgreSQL CPU seconds in wave | 49.09 / 27.07 | 45.26 / 27.20 |
| API / PostgreSQL mean cores | 4.33 / 2.39 | 4.43 / 2.66 |
| API / PostgreSQL throttled periods | 40 of 113 / 33 of 114 | 37 of 102 / 28 of 102 |
| Peak Node RSS | 2.787 GiB | 3.645 GiB |
| API / PostgreSQL peak cgroup memory | 2.817 / 1.039 GiB | 3.698 / 1.030 GiB |
| Mean Windows CPU / Docker VM non-idle CPU | 52.9% / 31.5% | 71.0% / 36.3% |
| Peak sampled PostgreSQL sessions / active | 16 / 10 | 16 / 9 |

The candidate used more peak memory and ran during a busier host window. Both runs recorded zero OOM events, zero swap allowance and zero PostgreSQL errors in the wave.

## Verification and reproduction

The regression held the real worker Ack after PostgreSQL had persisted revision 1. On the historical pool, the next real renew returned false and the parent terminated thread 1. On the fixed pool the same test held the slot until Ack, then published the next Change Set on the same thread. Other database cases exercised a stolen and already published same-revision claim, a real worker exit with code 7 and recovery on a new thread. The two-replica REST tests exercised supersession, lease expiry, discard and immutable Artifact reads.

The targeted PostgreSQL and REST run passed 15 tests. The runtime and pool unit suites passed 22 tests, including a missing Ack, an Ack during an in-flight renew, rejected publication, stale messages, stale exit and shutdown. The original pool lifecycle check also passed for the two-slot default and CPU-clamped and five-slot configurations. The full application build, changed-file ESLint and Prettier checks passed.

To reproduce, build product commit `9bf743f2` from a clean Git archive using the historical offline build recipe. With its local dependency image available, prepare the harness and run `python <output>/runner/run.py full <candidate-image-id> five`. The runner takes the Windows Heavy lock and starts a fresh database and API. The measurement used image `sha256:9ce12de69aae3fdfea5e9c0fc73ebe100759c5b1df521bc1305671ffe0e2b106`. [Harness preparation](../preview-slots-a8c80045/prepare.py) · [Offline build recipe](https://github.com/mfgAkilae/nsgfw/blob/cd27ef87a317b15f0e6ebfa39554c968afacc130/docs/performance/api-sizing-debffecd/Dockerfile.offline)

The runner removed the four containers and their internal network. The isolated PostgreSQL stores used tmpfs. Container, network and volume readbacks were empty, the candidate image tag was removed, and the Heavy lock was reacquired and released. The two-slot release decision and broader acceptance measurements remain open.

## Post-screen review correction

The measured build also accepted a matching Ack from a worker whose pending write had just lost its claim. A two-slot PostgreSQL regression held the original finish, let another claimant commit the same revision after the parent observed a renew miss, and delivered the rejected writer's Ack before the next tick. The measured build assigned the next job to the losing thread.

The follow-up checks the committed publication state and the deadline in the Ack handler after an observed miss. The regression now observes the losing thread exit, the next job succeed on a different thread, and the winner's Artifact remain intact. The delayed-success case continues to reuse its original thread. The follow-up passed 16 PostgreSQL/REST and 24 unit tests. The Full Estate timings above apply to the earlier measured build.
