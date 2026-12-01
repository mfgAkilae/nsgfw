# Issue 212: measuring the Preview candidates

Issue 212 asks for a Preview p95 of at most 2 s for 200 NSGs with 20 Editors
on the #128 container shape: two replicas of 4 vCPU / 8 GiB with four Preview
slots each. #128 measured 2.48 to 2.52 s
([results](../preview-slots-29cb5350/README.md#where-the-time-goes)). Its p95
Editor spent 0.84 s in the Rule PUT, 0.39 s in the 500 ms debounce, 0.96 s
waiting for a slot and 0.31 s in the service.

The application commit under test makes three candidates switchable at run
time. Its defaults equal #128, so an arm without settings is the baseline.
Measure each candidate on its own, then all together, with the #128 harness
in [../preview-slots-29cb5350/repro](../preview-slots-29cb5350/repro) and
without code changes on the measuring host.

## Switches

| Candidate | Switch | Read by | Values |
| --- | --- | --- | --- |
| Shorter Preview debounce | `NSGFW_PREVIEW_DEBOUNCE_MS` | each API process | 0 to 2000 ms, default 500 |
| Smaller Rule PUT response | `BENCH_RULE_RESPONSE=minimal` | each Editor thread of the parallel client | `full` (default) or `minimal` |
| Higher write admission | `NSGFW_RULE_WRITE_LIMIT` with `NSGFW_DATABASE_POOL_SIZE` | each API process | limit 1 to 32, default 4; pool 5 to 100, default 10; limit at most pool − 4 |

* **Debounce.** Each API process sets `nsgfw.preview_debounce_ms` on its
  connections, and the trigger from migration 050 makes a request due that
  long after its revision commits. An edit within the delay still replaces
  the pending request. `0` makes a request due at once, so only edits between
  two pool polls (100 ms) coalesce; treat it as a lower bound, not as a
  candidate.
* **Minimal response.** The Editor sends `Prefer: return=minimal` with its
  Rule PUT and gets only the written row, its global number and Folder
  membership, the Folder list, the new token and the Change set instead of
  the ~12 MB workspace. The API also skips assembling the workspace inside the
  write transaction. The Editor thread fails the wave if the API does not
  confirm with `Preference-Applied: return=minimal`.
* **Admission.** Each admitted Rule PUT holds one pooled connection for its
  transaction. The API refuses to start, and the patched bench API throws,
  unless four pool connections remain for sessions, Preview polls and claims
  and health checks. With two replicas, a limit of 10 admits all 20 Editors
  at once.

## Harness changes

* `matrix.sh` and `docker-matrix.sh` take an optional last column SETTINGS:
  `-` or a comma-separated list of the switches above. `settings.sh` rejects
  any other name and non-integer values.
* `arm.sh` and `docker-arm.sh` write the arm's switches to
  `out/LABEL/settings.txt`. `docker-arm.sh` passes the API switches into each
  container.
* `prepare.sh` makes the bench API read the API switches the way the server's
  startup does. It logs them as an `api settings` line: in `client.log` for
  native arms, in `out/LABEL/<container>.log` for container arms. Older
  checkouts ignore them.
* `editor.mjs` sends the preference and records `ruleResponse` and `putBytes`
  per Editor.
* `summarize.py` subtracts the arm's own debounce in `dueToClaimMs` and adds
  `settings` and `putBytes` to `summary.json`, `arms.csv` and `samples.csv`.

Keep the size as the second dash-separated field of each label:
`summarize.py` reads it from there.

## Proposed arms

[matrix-native.txt](matrix-native.txt) runs the shape of `s4x2p-200-s15`
(two native API processes, four slots each, parallel client, 15 s idle):
the baseline, debounce 250, 150 and 0 ms, the minimal response, admission
8 (pool 12) and 10 (pool 14), and all candidates together (150 ms, minimal,
10 / 14). Each runs at 200 and 201 NSGs.

[matrix-container.txt](matrix-container.txt) runs the #128 container shape
(two containers of 4 vCPU / 8 GiB, four slots each): the baseline, each
candidate at its expected setting and all together, at 200 and 201 NSGs.
Two such containers need a Colima VM with at least 9 vCPU and 18 GiB, for
example `colima start --cpu 10 --memory 20`; the #128 VM had 6 vCPU. Record
the host load average for each container arm, as #128 did.

Rerun the native arms whose p95 lies within 0.1 s of 2 s, and pick settings
from the container arms. If a single candidate does not reach 2 s, add
combinations of two before adding all three.

## Run

The prerequisites and lock are those of
[#128](../preview-slots-29cb5350/README.md#reproduce). Only the commit under
test needs a checkout; the control arms of #128 are not repeated.

```sh
set -eu
repo=$(git rev-parse --show-toplevel)
commit=$(git -C "$repo" rev-parse HEAD)   # the commit under test
evidence="$repo/docs/performance/preview-slots-29cb5350"
target="$repo/docs/performance/preview-target-212"
run=$(mktemp -d /private/tmp/nsgfw212-run.XXXXXXXX)
mkdir -p "$run/out" "$run/out/build-src" && cp -R "$evidence/repro" "$run/repro"
cp "$target"/matrix-*.txt "$run/repro/"
git -C "$repo" worktree add --detach "$run/src" "$commit"
python3 "$run/repro/locked.py" build-src "$run/src" bash "$run/repro/build.sh" "$run/out/build-src"
(cd "$run/src" && bash "$run/repro/prepare.sh" "$run/repro" "$repo")
cd "$run"
bash repro/matrix.sh < repro/matrix-native.txt
docker="$HOME/.cache/nsgfw212-docker/src"
mkdir -p out/build-docker "$(dirname "$docker")"
python3 repro/locked.py build-docker "$run" bash repro/docker-setup.sh "$repo" "$commit" "$docker" "$run/out/build-docker"
bash repro/docker-matrix.sh "$docker" < repro/matrix-container.txt
grep -hv '^#' repro/matrix-native.txt repro/matrix-container.txt | cut -d' ' -f1 | xargs python3 repro/summarize.py out "$target/results"
```

Before the waves, confirm that `grep '"api settings"' out/LABEL/client.log`
shows the intended values for a native arm with settings, and that
`pg.log` contains no `too many clients`. Homebrew PostgreSQL allows 100
connections; each replica opens its pool plus one per Preview, warning and
Commit thread.

## Acceptance checks

* `summarize.py` asserts for every Editor that the persisted Preview matches
  the uncached oracle and covers all 200 or 201 NSGs. A failed assertion
  fails the arm.
* 200 NSGs: `editToReadyMs` p95 at most 2000 on the container shape.
  201 NSGs: every Editor within 60 s, with computing polls before ready.
* Per arm, compare `putMs`, `putEndToClaimMs`, `dueToClaimMs` and the warm
  `serviceMs` with the #128 breakdown, `putBytes` for the response size and
  `claims` and `jobs` for one Preview per Editor. Each Editor edits once, so
  the wave does not exercise coalescing; see the
  [optional arm](#optional-arm-edits-inside-the-debounce).
* No lease release, statement timeout, connection timeout or OOM, as in #128.
* The pool reserve of four connections is a heuristic, not a measured value.
  In container arms with a raised admission, poll each container's
  `/readyz` during the wave and count 503 answers, and count failed Preview
  claim renewals and lease releases in `out/LABEL/<container>.log`. Any of
  them means the reserve is too small for that limit and pool size.

## Limits of the comparison

* `dueToClaimMs` is not comparable between full and minimal arms.
  `summarize.py` takes the Editor's audit entry as the commit time, and the
  API writes that entry at the end of the write transaction. With a full
  answer the API assembles the workspace between the revision update, which
  sets `due_at`, and that entry, so the commit time comes late by the
  assembly time and `dueToClaimMs` comes out short by the same amount. The
  minimal arm has almost no gap. Compare `putEndToClaimMs` across response
  modes instead; `commitToPutEndMs` has the same bias.
* A later harness should measure `claim − due_at` directly: let the patched
  worker log the request's `due_at` in its claim record next to the claim's
  wall time, and compute `dueToClaimMs` from both without the audit entry or
  the arm's debounce. This needs a harness change, so the running
  measurement keeps the current definition.

## Optional arm: edits inside the debounce

Each Editor of the waves above edits once. An optional arm has each Editor
write two or three edits 200 to 400 ms apart, so later edits land inside the
debounce of the earlier ones. It shows whether a shorter debounce computes
revisions that a later edit replaces at once (more than one claim per
Editor, cancelled jobs) and how long the last edit takes to its ready
Preview. `editor.mjs` would need an edit count and interval, and
`summarize.py` would need to check the last revision instead of revision 1,
so the arm waits for a later harness change.
`packages/db/test/preview-debounce.db.test.ts` covers coalescing of
separately committed edits in the meantime.

## Write-up

Write the results next to #128 in this directory: a `README.md` in the form
of [the #128 page](../preview-slots-29cb5350/README.md) with the arms table,
the time breakdown of the best arm, the chosen settings and their limits, and
the summarizer output under `results/`. The defaults in the application,
`infra/compose` and `infra/installation` (`preview_tuning`) change only after
that choice.
