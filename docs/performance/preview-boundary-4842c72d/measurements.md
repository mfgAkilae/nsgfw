# Boundary measurements on the two-slot release

On `4842c72d5a72b19895f1b3fcf217aeb50af2be3d`, the 200-NSG wave missed its 2 s target. The 201-NSG wave met its separate 60 s target. Each measurement covers one cold-start wave of 20 concurrent Editors. The 300-sample SLO acceptance remains open.

| Per-wave measurement | 200 Managed NSGs | 201 Managed NSGs |
| --- | ---: | ---: |
| Editors within the arm's target | 0/20 | 20/20 |
| Edit to decoded ready summary, p95 | 7.426 s | 7.275 s |
| Rule PUT to decoded response, p95 | 1.376 s | 1.343 s |
| Editors observing a computing response, then ready | 20/20 | 20/20 |
| Computing responses across Editors | 1,008 | 1,072 |
| Client errors / timeouts / PG statement timeouts | 0 / 0 / 0 | 0 / 0 / 0 |
| Full persisted artifact and summary matches | 20/20 | 20/20 |
| End of PUT to worker start, p95 | 5.609 s | 5.598 s |
| Start of PUT to claim, p95 | 7.029 s | 6.940 s |
| Claim to worker start, p95 | 0.316 s | 0.340 s |
| Cold jobs / warm jobs | 2 / 18 | 2 / 18 |
| Cold service wall time, p95 | 2.507 s | 2.901 s |
| Warm service wall time, p95 | 0.366 s | 0.420 s |
| Peak API RSS including both worker threads | 2,257.9 MiB | 2,248.6 MiB |

Both cold jobs in the 200 arm took more than 2.50 s in the worker alone. The cold loader took 1.831–1.838 s. Warm service stayed below 0.37 s. At rank 19 the interval between the PUT response and worker start exceeded 5.6 s. Together these observations locate the delay in the initial cold service and the wait for the two workers. The wait interval also includes debounce and scheduling. Each arm had 20 claims and 20 successful publications across two observed worker threads, with zero releases. All p95 values use nearest rank. The stage quantiles describe different observations and can overlap.

The sample CSV gives each Editor's Change set, revision, counts of changed and written NSGs, step count, pending polls, PUT and ready times, claim and service timings, cache hits, and result digests. The archives contain the complete synthetic persisted results, summaries and write plans. The diagnostic record includes the unchanged client's samples, worker events, uncached verifier output, seed counts, and host headroom readings. [40 Editor samples](results/samples.csv) · [Aggregate timings](results/summary.json) · [Diagnostic record](results/observations.ndjson.gz) · [200-NSG records](results/200-persisted.ndjson.gz) · [201-NSG records](results/201-persisted.ndjson.gz)

## Fixture and verification

A clean checkout of the release was built offline on an Apple M3 Max with Node 24.22.2, pnpm 10.32.1 and PostgreSQL 17.11. Each timed arm started its own fresh loopback cluster, API process and default two-slot worker pool. The fixture contained 20,000 Zones, 10,000 Rules and 10,000 Address objects. The seed generated 20,000 deployed NSGs and 20,000 subnet associations in the fixture environment. Each of the 20 independent Editor principals received its fixture instance grant, session and edit token. Each used the normal authenticated Rule PUT and current Preview GET. The fixture's deployment mode, environment scope, tenant, and empty Tool path configuration were used throughout. Identity and recovery/provider data came from the local fixture.

Before timing, the 204-Zone probe ran two Editors per size. All four returned the exact expected Managed NSG IDs in both the persisted diff and the list of `updateNsg` writes. The uncached verifier matched all four complete results and summaries. The measured waves used separate databases and the full fixture.

For each timed Edit, the REST client checked revision 1, the ready summary and the versioned artifact, including the added outbound allow to the selected destination on each expected NSG. The database check compared the complete sorted affected ID lists to `n0` through `n199` or `n200` and checked each Editor's actual instance grant. Every plan contained 200 or 201 writes in one ordered step. The worker instrumentation ran only around the timed clients. After restoring the emitted product files byte for byte, a separate verifier loaded each identical Set ID and revision with uncached `loadPreview`, materialized and computed a fresh result, and checked the entire persisted JSON result and summary, including the plan, write order, dependencies and publication fields. The compressed exports were decoded again and all result, summary and plan hashes were checked against the per-Editor record. [Client and fixture digests](results/inputs.sha256) · [Reference verifier](../preview-positive-debffec/verify.mjs)

## Chromium progress display

A separate browser gate reused the 201-arm Full Estate after timing. One additional fixture Editor created a draft rule affecting 201 NSGs through REST. Chromium then opened the production bundle, searched for that rule, edited its name in the Rule Grid, and pressed Enter. The actual browser PUT produced revision 2. Its normal DraftBar refresh and polling displayed **Computing Preview…** and then **201 NSGs · 1 write step** in the polite live region. The witness recorded five pending responses and the ready summary for the same Set ID and revision. The persisted plan contained exactly 201 NSG updates. The first visible pending observation was 61 ms after the Enter action began and the ready observation was at 1.502 s. This separate single-Editor UI observation is excluded from both latency distributions. [Browser record](results/chromium.json) · [Computing screenshot](results/ui-computing.png) · [Ready screenshot](results/ui-ready.png)

## Host capacity

Following the original storage stop, 23 stopped PG17 QA fixtures from completed runs released 3,291,504,640 bytes of allocated files. Disk availability changed from 474,808,320 to 3,825,737,728 bytes during cleanup. The run verified real paths, fixture provenance, server shutdown, open files, process references and Docker mounts before deletion. Sibling report hashes matched after deletion. The apparent 6.24 GiB in the ten earlier #128 dependency installs included roughly 5 MiB of exclusive regular-file data on APFS. Those installations were kept.

The shared Mac-Heavy lock covered the build, probe, both serialized arms, browser gate and exports. The full clusters occupied 535,380/535,356 KiB immediately after seeding and 554,392/554,424 KiB after verification. Minimum sampled free disk was 2.80 GiB during the 200 run and 4.33 GiB during the 201 run. The run sampled available disk and memory pressure every second, with an abort below 1,280 MiB available disk or 40% on the macOS memory-pressure reading.

## Reproduction

The runnable wrappers expect this Mac's Homebrew PG17 and Node 24 paths, its offline pnpm dependency store, and the installed Playwright Chromium revision from the lockfile. The results here used macOS on arm64. The historical inputs are release `4842c72d`, client fixture `6c92c41e`, seed wrapper `d62d5302` and worker diagnostics `0794d928`. Set `evidence` to the directory containing this report and run from the product Git repository with those objects available. Each execution needs a fresh run directory.

```sh
set -eu
repo=$(git rev-parse --show-toplevel)
: "${evidence:?absolute path to preview-boundary-4842c72d in the evidence checkout}"
run=$(mktemp -d /private/tmp/nsgfw128-boundary-run.XXXXXXXX)
cp "$evidence"/repro/* "$run/"
git -C "$repo" worktree add --detach "$run/src" 4842c72d5a72b19895f1b3fcf217aeb50af2be3d
cd "$run/src"
python3 "$run/locked.py" build bash "$run/build.sh"
bash "$run/prepare.sh"
python3 "$run/locked.py" probe bash "$run/arm.sh" probe
python3 "$run/locked.py" 200 bash "$run/arm.sh" 200
python3 "$run/locked.py" export-200 bash "$run/export.sh" 200
df -Pk "$run"
python3 "$run/locked.py" 201 bash "$run/arm.sh" 201
python3 "$run/locked.py" ui bash "$run/ui.sh"
python3 "$run/locked.py" export-201 bash "$run/export.sh" 201
python3 "$run/summarize.py" "$run" "$run/results"
node "$run/check-exports.mjs" "$run/results"
```

The 200 arm's timing client exited 1 for the 2 s target. The arm wrapper recorded this and completed the database and uncached checks. To reclaim space between arms on the measured host, the run released its own shut-down 200-arm cluster after verifying the exported 20 Set IDs against the oracle. Build and fresh-arm startup used a 3 GiB disk threshold. Starting an existing cluster for export or UI used 2 GiB. The browser gate uses the same diagnostic server configured with its actual loopback origin, allowing the normal browser-origin check on the Rule Grid PUT. It creates its own additional Rule and Set after the timed run.
