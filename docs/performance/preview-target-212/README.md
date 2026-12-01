# Issue 212 Preview candidates at the #128 container shape

Application commit `bf4f80ee` makes three candidates for the 2 s Preview
target switchable at run time: a shorter Preview debounce, a minimal Rule PUT
answer and a higher Rule write admission. This page records the waves that
measured each candidate on its own and all together, and the defaults chosen
from them. [MEASURE.md](MEASURE.md) describes the switches, the harness
changes and the arm matrix.

**Result.** The 2 s p95 for 200 NSGs is out of reach on the #128 container
shape of two replicas with 4 vCPU / 8 GiB and four Preview slots each. The
best container arm, all candidates together, reached 2.89 s; the best native
arm reached 2.41 s. The bottleneck is the slot queue: 20 Previews share eight
slots. The minimal answer cut the Rule PUT p95 from 0.86 to 0.50 s natively
and the response from 12 MB to 1.8 KB. A 150 ms debounce saved 0.18 s; 0 ms
saved no more. Admission limits of 8 and 10 per replica had no effect. All
201-NSG waves finished within 60 s and showed the computing state. Every
artifact matched the uncached oracle, and no lease release, timeout or OOM
occurred.

## Load and metric

Load and metric are those of [#128](../preview-slots-29cb5350/README.md#load-and-metric):
20,000 Zones, 10,000 Rules and 10,000 Objects, 20 Editors that each add one
Rule touching 200 or 201 managed NSGs, and Edit→ready from the start of the
Rule PUT to the first Preview poll that reports ready, polled every 75 ms.
The p95 is rank 19 of 20. All arms used the parallel client, four slots per
replica and two replicas. Native arms waited 15 s idle before the burst;
container arms let every slot finish its warm-up for 15 s after start.

Each arm label names its candidates: `b` is the baseline with the #128
defaults, `d` the debounce in ms, `m` the minimal answer, `w` the Rule write
admission per replica (with a pool of admission + 4), `all` all three
(150 ms, minimal, 10 / 14). A leading `c` marks a container arm, and a
trailing `r` a repeat.

## Results

Native arms ran on the measuring Mac without CPU limits, with PostgreSQL 17
on the same host. Container arms ran each API replica in its own
container of 4 vCPU / 8 GiB inside a Colima VM with 10 vCPU and 20 GiB, while
PostgreSQL and the client stayed native. Times are seconds. *Settings* uses
`d150` for `NSGFW_PREVIEW_DEBOUNCE_MS=150`, `min` for the minimal answer
(`BENCH_RULE_RESPONSE=minimal`) and `w10/p14` for
`NSGFW_RULE_WRITE_LIMIT=10` with `NSGFW_DATABASE_POOL_SIZE=14`. *Within
target* counts Editors within 2 s at 200 NSGs and within 60 s at 201 NSGs;
at 201 NSGs it also gives the fewest computing polls any Editor saw before
ready. *PUT end→worker start* covers the debounce, waiting for a free slot and
the claim. API RSS peak sums both replicas.

| Arm | Platform | Settings | NSGs | Edit→ready p50 | p95 | Within target | PUT p95 | PUT end→worker start p95 | Service warm p95 | API RSS peak GiB | PUT bytes p50 | Artifacts = oracle |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| b-200-s15 | native | – | 200 | 2.40 | 2.82 | 8/20 | 0.86 | 1.51 | 0.92 | 5.50 | 11,972,973 | 20/20 |
| d250-200-s15 | native | d250 | 200 | 2.19 | 2.71 | 8/20 | 0.97 | 1.25 | 0.96 | 5.48 | 11,972,973 | 20/20 |
| d150-200-s15 | native | d150 | 200 | 2.21 | 2.64 | 8/20 | 1.08 | 1.17 | 1.09 | 5.51 | 11,972,973 | 20/20 |
| d0-200-s15 | native | d0 | 200 | 2.19 | 2.67 | 8/20 | 1.14 | 1.08 | 1.15 | 5.47 | 11,972,973 | 20/20 |
| m-200-s15 | native | min | 200 | 2.37 | 2.95 | 8/20 | 0.50 | 1.89 | 0.95 | 5.24 | 1,842 | 20/20 |
| w8-200-s15 | native | w8/p12 | 200 | 2.38 | 2.88 | 7/20 | 0.90 | 1.53 | 0.91 | 5.33 | 11,972,973 | 20/20 |
| w10-200-s15 | native | w10/p14 | 200 | 2.27 | 2.77 | 8/20 | 0.95 | 1.41 | 0.88 | 5.41 | 11,972,973 | 20/20 |
| all-200-s15 | native | d150, min, w10/p14 | 200 | 1.91 | 2.41 | 10/20 | 0.50 | 1.47 | 0.90 | 5.25 | 1,842 | 20/20 |
| dm-200-s15 (extra) | native | d150, min | 200 | 1.93 | 2.45 | 10/20 | 0.50 | 1.50 | 0.87 | 5.33 | 1,842 | 20/20 |
| b-201-s15 | native | – | 201 | 2.40 | 2.94 | 20/20 (≥11 polls) | 0.84 | 1.64 | 0.90 | 5.53 | 11,972,980 | 20/20 |
| d250-201-s15 | native | d250 | 201 | 2.24 | 2.76 | 20/20 (≥9 polls) | 0.87 | 1.44 | 1.02 | 5.43 | 11,972,980 | 20/20 |
| d150-201-s15 | native | d150 | 201 | 2.22 | 2.70 | 20/20 (≥6 polls) | 1.12 | 1.12 | 1.08 | 5.37 | 11,972,980 | 20/20 |
| d0-201-s15 | native | d0 | 201 | 2.12 | 2.55 | 20/20 (≥5 polls) | 1.20 | 0.93 | 1.08 | 5.52 | 11,972,980 | 20/20 |
| m-201-s15 | native | min | 201 | 2.33 | 2.81 | 20/20 (≥14 polls) | 0.51 | 1.88 | 0.98 | 5.33 | 1,849 | 20/20 |
| w8-201-s15 | native | w8/p12 | 201 | 2.43 | 3.07 | 20/20 (≥11 polls) | 0.96 | 1.65 | 0.99 | 5.36 | 11,972,980 | 20/20 |
| w10-201-s15 | native | w10/p14 | 201 | 2.40 | 2.92 | 20/20 (≥9 polls) | 0.94 | 1.55 | 0.90 | 5.37 | 11,972,980 | 20/20 |
| all-201-s15 | native | d150, min, w10/p14 | 201 | 1.96 | 2.56 | 20/20 (≥8 polls) | 0.50 | 1.59 | 0.87 | 5.31 | 1,849 | 20/20 |
| allr-201-s15 (repeat) | native | d150, min, w10/p14 | 201 | 1.93 | 2.47 | 20/20 (≥8 polls) | 0.51 | 1.48 | 0.94 | 5.43 | 1,849 | 20/20 |
| cb-200-par | container | – | 200 | 3.39 | 4.20 | 0/20 | 1.29 | 2.19 | 1.57 | 4.99 | 11,972,973 | 20/20 |
| cbr-200-par (repeat) | container | – | 200 | 3.01 | 3.51 | 0/20 | 1.17 | 1.90 | 1.36 | 5.42 | 11,972,973 | 20/20 |
| cd150-200-par | container | d150 | 200 | 2.93 | 3.48 | 0/20 | 1.49 | 1.47 | 1.67 | 5.40 | 11,972,973 | 20/20 |
| cm-200-par | container | min | 200 | 2.95 | 3.52 | 0/20 | 0.55 | 2.43 | 1.28 | 5.37 | 1,842 | 20/20 |
| cw10-200-par | container | w10/p14 | 200 | 3.10 | 3.66 | 0/20 | 1.26 | 1.89 | 1.51 | 5.42 | 11,972,973 | 20/20 |
| call-200-par | container | d150, min, w10/p14 | 200 | 2.54 | 3.07 | 6/20 | 0.60 | 2.01 | 1.25 | 5.38 | 1,842 | 20/20 |
| callr-200-par (repeat) | container | d150, min, w10/p14 | 200 | 2.33 | 2.89 | 8/20 | 0.56 | 1.87 | 1.17 | 5.33 | 1,842 | 20/20 |
| cx100w12-200-par (extra) | container | d100, min, w12/p16 | 200 | 2.40 | 3.03 | 8/20 | 0.59 | 1.90 | 1.23 | 5.29 | 1,842 | 20/20 |
| cx0-200-par (extra) | container | d0, min, w10/p14 | 200 | 2.38 | 2.92 | 8/20 | 0.60 | 1.81 | 1.26 | 5.39 | 1,842 | 20/20 |
| cb-201-par | container | – | 201 | 3.12 | 3.58 | 20/20 (≥10 polls) | 1.25 | 1.83 | 1.47 | 5.36 | 11,972,980 | 20/20 |
| cd150-201-par | container | d150 | 201 | 2.74 | 3.24 | 20/20 (≥6 polls) | 1.48 | 1.30 | 1.43 | 5.51 | 11,972,980 | 20/20 |
| cm-201-par | container | min | 201 | 2.86 | 3.39 | 20/20 (≥15 polls) | 0.57 | 2.31 | 1.23 | 5.16 | 1,849 | 20/20 |
| cw10-201-par | container | w10/p14 | 201 | 3.10 | 3.67 | 20/20 (≥13 polls) | 1.26 | 1.99 | 1.48 | 5.46 | 11,972,980 | 20/20 |
| call-201-par | container | d150, min, w10/p14 | 201 | 2.50 | 3.08 | 20/20 (≥11 polls) | 0.56 | 2.03 | 1.28 | 5.10 | 1,849 | 20/20 |

## Where the time goes

The p95 Editor spent:

| Step | all-200-s15 (native, best) | callr-200-par (container, best) | b-200-s15 (native baseline) | cb-200-par (container baseline) |
| --- | ---: | ---: | ---: | ---: |
| Rule PUT | 0.50 | 0.54 | 0.85 | 1.29 |
| Commit to the end of the debounce | 0.15 | 0.14 | 0.40 | 0.34 |
| Waiting for one of eight slots | 1.33 | 1.73 | 1.10 | 1.85 |
| Preview service on loaded inputs | 0.39 | 0.45 | 0.41 | 0.64 |
| Poll until ready | 0.04 | 0.03 | 0.06 | 0.08 |
| **Edit→ready** | **2.41** | **2.89** | **2.82** | **4.20** |

Most of what the debounce and the minimal answer save moves into the slot
queue. Twenty Previews arrive within about a second, and eight slots serve
them in two to three rounds. Under the 4 vCPU limit four concurrent services
share four cores: the warm service p50 is 0.67 s and its p95 1.2 to 1.3 s.

## Candidates

* **Minimal Rule PUT answer.** The only candidate with a clear effect on the
  PUT: its p95 fell from 0.86 to 0.50 s natively and from 1.2–1.3 to 0.55 s in
  the containers, and the median response from 11,972,973 to 1,842 bytes. The
  API RSS peak fell slightly. On its own it did not lower the Edit→ready p95,
  because the Previews then queued earlier: `m-200-s15` waited 1.89 s from PUT
  end to worker start against 1.51 s for the baseline.
* **Debounce.** 150 ms saved 0.18 s natively (2.64 against 2.82 s), 250 ms
  saved 0.11 s. 0 ms was no better than 150 ms: 2.67 against 2.64 s natively,
  and 2.92 s in `cx0-200-par` against 2.89 to 3.07 s for the 150 ms container
  arms with the same other settings.
* **Write admission.** Admitting 8 (pool 12) or 10 (pool 14) Rule writes per
  replica had no measurable effect. The PUT p95 did not fall. With the minimal
  answer, `dm-200-s15` without a raised admission (2.45 s) matched
  `all-200-s15` (2.41 s), and in the containers `cm-200-par` reached a PUT p95
  of 0.55 s against 0.56 to 0.60 s for the `call` arms. CPU and serialization
  bound the PUT, not the admission queue.
* **All together.** Only the combination lies clearly below the container
  baseline: 3.07 and 2.89 s against 4.20 and 3.51 s.

## Chosen settings

* **Preview debounce 150 ms.** A process without `NSGFW_PREVIEW_DEBOUNCE_MS`
  now uses 150 ms. It took 0.18 s off the native p95, and a shorter delay
  saved nothing more while coalescing fewer rapid edits. Replicas that predate
  the setting keep the trigger's 500 ms.
* **Minimal Rule PUT answer.** The console already sends
  `Prefer: return=minimal` with every Rule PUT. The API applies it only for
  Editors with a Role in the instance Scope; scoped Editors keep the full
  workspace, because a draft edit can change which other Rules they can read.
  It removes a 12 MB response per edit and the workspace assembly inside the
  write transaction.
* **Admission and pool stay at 4 / 10.** A higher admission brought no
  measurable gain and holds one more PostgreSQL connection per admitted write
  on every replica.

`infra/compose` and the `preview_tuning` input of `infra/installation` use
these values unless an operator sets others.

## Remaining bottleneck

Even with a PUT of 0.55 s, no debounce and a 0.03 s poll, slot queue and
service add up to about 2.2 s in the containers. Reaching 2 s needs about one
free slot per Editor in the burst, or a shorter service under load. The
following figures are **estimated, not measured**: three replicas (12 slots)
would reach about 2.1 s, and five replicas (20 slots) about 1.5 to 2 s. As in
#128, PostgreSQL would need more than its current two vCores for more
replicas.

## Limits

* **Slower host than in #128.** The native baseline measured 2.82 s (a first
  try 2.97 s) against 2.52 s for the same shape in #128, and its warm service
  p95 0.92 s against 0.80 s. Logging, Spotlight, XProtect and Defender ran in
  the background. The load average at rest was about 2.4 to 2.7, and the
  15-minute load average during the matrix 3.2 to 4.8, mostly from the waves
  themselves (the API used about seven cores). The runner waited before each
  arm until the 1-minute load average was at most 6. `all-201-s15` started
  during an XProtect scan at 86 % CPU and was repeated as `allr-201-s15`
  (2.47 s against 2.56 s). [results/variants.csv](results/variants.csv)
  records the load averages at the start of each arm.
* **Container noise.** Repeats in the containers differed by 0.3 to 0.7 s:
  4.20 and 3.51 s for the baseline, 3.07 and 2.89 s for all candidates. The
  single candidates cannot be told apart from the baseline there. Choose
  container settings from the combination, and confirm the p95 on a deployed
  Instance.
* **Additional arms.** Beyond [the matrix](MEASURE.md#proposed-arms) the run
  added two container arms at the edges of the switches (`cx100w12-200-par`:
  100 ms, minimal, 12 / 16; `cx0-200-par`: 0 ms, minimal, 10 / 14), the
  repeats `cbr-200-par`, `callr-200-par` and `allr-201-s15`, and
  `dm-200-s15` to check the chosen settings without a raised admission. That
  combination ran natively only, not in a container.
* **Failed attempts.** The first attempt of `cd150-200-par` lost the client's
  connection through the Colima port forward during session setup, before the
  wave; both containers exited normally without OOM. The second attempt
  failed in `initdb`, because `docker-arm.sh` removed the PostgreSQL cluster
  only after a successful arm. The third attempt ran cleanly. `docker-arm.sh`
  now removes the cluster on every exit.
* **Container process figures.** Every container runs the API as pid 1, and
  the summarizer used for these results merged both containers' monitor and
  worker series. For container arms, `apiMeanCores` and
  `apiRssBeforeBurstMiB` in [results/arms.csv](results/arms.csv) and
  `threadsUsed`, the warm-up thread counts and `apiSampledPeakRssMiB` in
  `summary.json` therefore show about one container instead of two. The API
  RSS peak above comes from each process's `maxRSS` and is correct.
  `docker-arm.sh` now keeps each container's records in its own file, and
  `summarize.py` keys the series by replica. Container arms still have no
  PostgreSQL CPU samples.
* **`dueToClaimMs`** is not comparable between full and minimal arms; see
  [MEASURE.md](MEASURE.md#limits-of-the-comparison).
* Each Editor edited once, so the waves did not exercise coalescing within
  the shorter debounce; see the
  [optional arm](MEASURE.md#optional-arm-edits-inside-the-debounce).

## Files

* [results/arms.csv](results/arms.csv): one row per arm, as the summarizer
  wrote it.
* [results/variants.csv](results/variants.csv): platform, client, slots,
  replicas, limits, settings and the load averages at the start of each arm.
* `samples.csv` (one row per Editor), `summary.json` and each arm's raw
  records stayed on the measuring Mac, in `~/nsgfw-bench/212-run/results/`
  and `~/nsgfw-bench/212-run/out/<arm>/`.

## Reproduce

Follow [MEASURE.md](MEASURE.md#run) with commit `bf4f80ee`. The run used an
extracted tarball of that commit instead of a worktree, with a `git` shim that
answers `git rev-parse HEAD`, and a separate Colima profile with 10 vCPU and
20 GiB. The additional arms are matrix lines of the same form; their settings
are in [results/variants.csv](results/variants.csv).
