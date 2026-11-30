# Canonical IPv4 range parsing in the Preview worker

On the Mac Full Estate, each one-NSG Preview parsed 20,000 distinct prefixes while building the two incremental translation contexts. Direct decimal IPv4 parsing reduced median thread CPU for those contexts from 121.2 to 47.2 ms. The observed edit-to-ready p95 fell from 7.298 to 6.175 s (15.4%). Both waves missed the 2 s target.

The base was `f7317b9c85b43e342f4ef0b5adbb5f4b6b6a9f35` and the product candidate was its direct child `f1b3b1564f4f0def1a500117e4cf8785e3af6194`. The engine recognizes four canonical decimal octets and an optional canonical CIDR width from 0 through 32. It normalizes host bits with exact unsigned arithmetic and sends all other inputs to the existing address/CIDR parsers. Each translation still creates its own prefix reader.

## Full Estate

| Measurement | Base p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Authenticated Rule PUT to ready summary, s | 5.282 / 7.298 | 4.703 / 6.175 |
| Rule PUT, s | 1.031 / 1.512 | 0.966 / 1.442 |
| Geometry, thread CPU ms | 121.239 / 127.483 | 47.159 / 54.579 |
| Prefix calls within geometry, estimated thread CPU ms | 104.441 / 109.312 | 29.056 / 32.147 |
| Worker service, ms | 358.776 / 2307.625 | 275.328 / 2037.346 |
| Worker service, thread CPU ms | 276.731 / 1442.506 | 192.629 / 1377.918 |

Quantiles use nearest rank across all 20 Editors in each wave. Geometry covers construction of the shared range reader and both calls to `versionContext`. It includes prefix parsing. The worker recorded thread CPU around this whole stage and counted every `addressRange` call within it. The prefix estimate scales sampled thread CPU by total calls divided by sampled calls. Each arm timed 12,503 of its 400,000 calls. Short-call estimates include timer overhead. Both arms used the same [emitted-code instrumentation](instrument.py).

Each arm started two worker threads, claimed 20 jobs, and published 20 ready revisions. On two cold jobs per arm, both the pinned translation and deployed-state readers missed. Both readers hit on the other 18 jobs. Cold worker service spanned 2.308–2.354 s on the base and 2.037–2.044 s on the candidate. Both arms recorded zero client errors, client timeouts, PostgreSQL statement timeouts, release attempts and repeat claims. API peak RSS including worker threads increased from 2743.7 to 2890.0 MiB. This is one fresh wave per arm, including startup and GC variation.

## Fixture and oracle

Both arms used an Apple M3 Max with Node 24.22.2, pnpm 10.32.1, native PostgreSQL 17.11 and the Mac heavy-test lock. Each arm started a fresh loopback cluster and API with the production default of two Preview slots. PostgreSQL used 128 MiB shared buffers, 4 MiB work memory, 100 maximum connections, JIT enabled and `pg_stat_statements` preloaded. The fixture seeded 20,000 Zones, 10,000 Rules, 10,000 Objects and 40,000 deployed rows. Twenty separate Editors used the ordinary Rule PUT to change one NSG each, polled every 75 ms and read the resulting artifacts.

The [existing native fixture recipe](../preview-positive-debffec/README.md#run-details) supplies the client, estate, setup, API and verifier. The measured client SHA-256 was `199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668`, the estate was `d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297`, and the API harness was `1d08a65df33edf30ee3d0873d28fc835b6ad10ecd4a25e6f174283ecff804dee`. Use the existing full profile and set `WORKER_LOG` to a fresh file. After seeding and before starting the client, run `python3 instrument.py <built-checkout> <empty-backup-dir>`. Restore the backed-up emitted files byte for byte after the client exits.

For each wave, the verifier ran from the restored **base** build against that arm's database. For every measured Change set ID and revision, it loaded the inputs with ordinary uncached `loadPreview`, computed the complete result and summary, and compared both with the persisted JSONB, including `readBaseVersion` and `reviewEngine`. All 40 comparisons passed. The per-editor samples include SHA-256 of the UTF-8 PostgreSQL JSONB text for the full result and summary. [Samples and oracle digests](samples.csv) · [Verifier](../preview-positive-debffec/verify.mjs)

## Correctness checks

The engine differential covers all 33 CIDR widths across 256 generated hosts, including bare hosts, then compares values or error classes and messages for noncanonical IPv4, IPv6, mapped and compatible addresses, whitespace, trailing line terminators, invalid widths and malformed inputs. A separate deterministic comparison of the two compiled checkouts matched all 34,000 generated cases.

The candidate passed the normal TypeScript and web build, the focused test typecheck, changed-file ESLint and Prettier, and all 362 unit tests.

Ten PostgreSQL/REST suites ran with one test worker. The 81 unconditional cases passed, including External ASG pins in REST edits, rebase and inventory adoption. Four upgrade cases require compiled historical releases. With the 036 checkout at `33bb19a4700ff9476b0208e3dd3e935d242f0b61` and 039a at `5b69d1e61351f7f36eaf14bbf1f84dcd44e2b6c3`, three passed. One existing 039a-to-current worker test failed on both the candidate and untouched base because the expected persisted row was absent.

The failing fixture posts a bare `PreviewClaim` directly to the current worker. The production pool also sends a shared `publication` cell, which `finishPreview` uses before inserting the artifact. A separate diagnostic copy supplied that cell for the current worker and passed the complete External ASG revision and write-plan assertions on the candidate. The existing upgrade test still needs its fixture updated. [Fixture](../../../apps/server/test/external-asg-preview-upgrade.db.test.ts#L142) · [Production dispatch](../../../apps/server/src/preview-pool.ts#L94)
