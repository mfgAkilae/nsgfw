# Single-Rule validation in Preview materialization

The candidate reduced median warm validation CPU from 24.47 to 10.20 ms on the Mac Full Estate. The measured edit-to-ready p95 increased from 6.761 to 8.444 s. Both waves exceeded the 2 s target. This scratch change demonstrates lower validation cost. The load result does not support promoting it as a latency fix.

The base is `4842c72d5a72b19895f1b3fcf217aeb50af2be3d`. The candidate is its direct child `79748418951a527e465eebc39cd42247a66bc991`. The earlier 6.175 s result came from a separate run on `f1b3b156`. [Earlier screen](../preview-prefix-f7317b9c/README.md)

## Normal API and PostgreSQL

Each arm ran one wave of 20 distinct Editors against a fresh loopback PostgreSQL cluster and API on an Apple M3 Max. The unchanged client submitted an ordinary authenticated Rule PUT with `verb: create` for each Editor, then polled every 75 ms until its published revision was ready. Each change affected one NSG. The fixture contained 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. Both arms used the default two Preview slots, Node 24.22.2 and native PostgreSQL 17.11 under the shared Mac heavy-test lock. PostgreSQL used 128 MiB shared buffers, 4 MiB work memory and 100 maximum connections.

| Wall time, ms | Base p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Rule PUT to ready summary | 5309 / 6761 | 6614 / 8444 |
| Rule PUT response | 1040 / 1529 | 1476 / 2179 |
| PUT start to successful claim | 4939 / 6457 | 6299 / 8116 |
| Claim to worker start | 0 / 369 | 1 / 929 |
| Worker load | 63.1 / 1935.6 | 72.0 / 2424.3 |
| Lease renewal | 0.37 / 0.91 | 0.42 / 5.20 |
| Materialization | 31.5 / 297.9 | 19.8 / 341.6 |
| Engine including policy comparison | 167.6 / 310.0 | 179.0 / 361.1 |
| Fenced publication | 27.0 / 34.3 | 32.4 / 46.0 |
| Total worker service | 289.0 / 2579.6 | 308.9 / 3189.7 |
| Worker completion to ready response | 44 / 87 | 49 / 90 |

The table uses nearest rank over all 20 Editors. The time to claim starts with the PUT and overlaps its response latency. Materialization includes baseline preparation, Rule replay and candidate validation. Quantiles summarize each stage independently. Peak API RSS including worker threads was 2285.3 MiB on the base and 2619.8 MiB on the candidate.

Each arm had two cold jobs and 18 warm jobs. Both the pinned translation and deployed-state readers hit for every warm job. The two cold jobs spent 1936 ms each in the base loader and 2424–2476 ms in the candidate loader. Their full baseline parse and freeze took 255–257 and 304–312 ms of thread CPU, respectively.

| Warm worker thread CPU, ms | Base p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Retrieve normalized baseline | 0.008 / 0.010 | 0.009 / 0.014 |
| Replay Rule log | 1.78 / 2.38 | 2.14 / 2.67 |
| Validate candidate Rules | 24.47 / 28.59 | 10.20 / 11.59 |
| Materialize entire draft | 31.00 / 36.55 | 19.46 / 22.75 |
| Compute Preview | 156.90 / 172.78 | 171.20 / 196.42 |
| Total service | 197.46 / 222.22 | 197.43 / 240.64 |

Warm validation used 58% less median thread CPU, and total warm materialization used 37% less. Median warm service wall time rose from 282.0 to 302.7 ms. PUT latency, cold startup and engine times also rose. One wave per arm cannot establish how much of the end-to-end difference the change caused. Screening stopped at one NSG.

## Editing an existing Rule

A separate authenticated PUT updated the published Rule `r0` on a fresh Full Estate, narrowing its source from two Zones to one. Both builds loaded the same saved revision through their own normal guarded Preview readers. One Node process alternated the order of the two builds on each pair and compared their complete ready results. Four pairs warmed both builds, then ten pairs measured worker functions directly, outside the API timing window.

| Existing Rule edit, ms | Base p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Materialization, wall | 31.05 / 34.75 | 14.49 / 23.38 |
| Materialization, thread CPU | 30.98 / 34.53 | 14.44 / 23.37 |
| Engine, wall | 152.13 / 164.02 | 140.00 / 241.68 |
| Engine, thread CPU | 150.70 / 162.81 | 137.66 / 238.78 |

Materialization used less thread CPU in all ten measured pairs. The paired savings ranged from 10.16 to 18.88 ms with a median of 16.19 ms. All 14 pairs returned equal artifacts. The engine had higher variation, including a 238.78 ms candidate CPU sample. These replay times exclude load, queueing, publication and client polling. To reproduce, copy the probe into the candidate's emitted bench directory and run it from the candidate checkout root with the base checkout as its argument after seeding an isolated Full Estate. [Replay samples](replay.csv) · [Existing-Rule probe](replay-edit.mjs)

## Publication and stale writes

Each arm started two workers, claimed 20 distinct jobs and committed all 20 revision-1 artifacts. Both produced zero repeat claims, releases, client errors, client timeouts and PostgreSQL statement timeouts. After restoring all instrumented files byte for byte, the unmodified base verifier used uncached `loadPreview` on each arm's own database. It compared the complete persisted artifact and summary with the same set ID and revision, including `readBaseVersion` and `reviewEngine`. All 40 pairs matched. The client independently read all 40 artifacts and checked the expected outbound rule and NSG. The CSV includes each persisted result and summary's PostgreSQL JSONB SHA-256. [Per-editor stage timings, RSS and digests](samples.csv) · [Oracle](../preview-positive-debffec/verify.mjs)

After the candidate wave, the base and candidate APIs each authenticated as the same 20 measured authors and retried a create with their stale pre-edit tokens. All 40 attempts returned HTTP 409. An exact before/after read of each current Preview response confirmed that the revision, active token and ready summary survived. The initial probe on the base-arm database counted the seed publisher's Change set and stopped before its first PUT. The corrected probe selects the measured set IDs from the client log. [Stale-token probe](stale.mjs)

## Validation boundary

The normal reader still establishes database visibility, validates the entire published base with `ruleBaseSchema` and freezes it recursively. Reuse requires the precise normalized baseline held for that published object and space. For one ordinary create or edit, the model validator parses the changed Rule against that baseline catalog. Every other candidate Rule must consume a distinct original object identity and have an ID different from the replacement's normalized ID. The identity set lives only for this call. The changed Rule retains Zod's parsed data and nested copies.

Any uncertain identity, duplicate, invalid Rule or unavailable published baseline goes through the original full-array parser, which produces the original error data and order. Object, Zone and space operations continue through the complete Rule Base schema. Adopt, Folder and retranslation operations retain their previous validation path.

## Reproduction

Use two built checkouts, the existing native fixture and the unmodified client. The client SHA-256 was `199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668`. The estate SHA-256 was `d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297`. Both arms used the same diagnostic API, setup and verifier. Set `WORKER_LOG` to an empty per-arm file, run `python3 instrument.py <built-checkout> <empty-backup-dir>` after seeding and restore the backed-up files before the oracle. The worker records elapsed time and thread CPU around each stage. The load test, production pool and API payloads are unchanged. [Native fixture recipe](../preview-positive-debffec/README.md#run-details) · [Emitted-code instrumentation](instrument.py)

## Correctness checks

The candidate passed the normal TypeScript and web build, repository-wide ESLint, Prettier and license checks, a focused test typecheck and all 362 unit tests. A fresh PostgreSQL cluster ran 107 tests across 15 suites with one Vitest worker. The selected cases exercised ordinary and stale Rule PUTs, permissions and cache visibility, Preview claims and publication, policy settings and Zone flows, rebase, approval, engine transitions and inventory adoption. Historical 036 and 039a upgrade scenarios ran against compiled checkouts at `33bb19a4700ff9476b0208e3dd3e935d242f0b61` and `5b69d1e61351f7f36eaf14bbf1f84dcd44e2b6c3`.

The new PostgreSQL tests cover retained and mutable readers, equal-looking objects from another parse, a change of internal address space, create and replacement, multiple operations, Folder layout, Adopt, engine proposals and a malformed historical catalog. The differential checks compare returned values or the full Zod issue array, message and name for duplicate IDs at different positions, repeated object identities, wrong-kind and missing references, unknown fields, invalid owners and dates, and optional fields. [Regression tests](../../../packages/db/test/preview-rule-validation.db.test.ts)
