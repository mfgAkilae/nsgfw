# Windows Rule PUT response cost

Twenty independent Editors created one Rule each through authenticated REST. Every edit affected one NSG on a fresh Full Estate with 20,000 Zones, 10,000 Rules and 10,000 Objects. Each timed PUT included receipt and JSON decoding by the client. All 60 edits across the three waves produced the expected persisted Preview artifact. The client reported zero errors and zero deadlines.

The reference API ran commit `1da9b876154a27f01db12123e08e5604b0c19fe2`. The fixture returned about 11.97 MB per successful PUT. Zones accounted for 7.00 MB and Objects for 0.73 MB in the initial workspace. The reference serialized the full projected object on every edit.

The selected implementation reuses the UTF-8 encoding of the last Zone selection and the last Object selection. Each hit checks the length, row identity and order against the actual projection for the current request. A fill requires recursively frozen JSON rows. Each weak key is the selection's first row. The route encodes all other fields from the current workspace and sends the resulting bytes as JSON. Mutable selections use fresh bytes. The code runs after the transaction, audit delivery and write-slot release.

## One wave per implementation

| Measurement | Reference | Per-row strings (rejected) | UTF-8 blocks |
| --- | ---: | ---: | ---: |
| PUT p50 | 1.441 s | 2.181 s | 1.435 s |
| PUT p95 | 2.733 s | 4.362 s | 2.352 s |
| Admission wait p95 | 1.908 s | 2.648 s | 1.386 s |
| Time holding write slot p95 | 596 ms | 935 ms | 504 ms |
| Workspace projection p50 | 7.45 ms | 10.18 ms | 7.13 ms |
| Slot release to response write, median thread CPU | 27.13 ms | 40.56 ms | 22.13 ms |
| Slot release to response write, p95 thread CPU | 39.21 ms | 74.70 ms | 30.26 ms |
| Slot release to response write, p95 wall | 76.80 ms | 121.99 ms | 70.95 ms |
| Response write to server finish, p95 wall | 144.78 ms | 218.47 ms | 228.88 ms |
| Edit to ready p95 | 24.066 s | 37.552 s | 22.974 s |
| API CPU | 46.42 s | 68.15 s | 43.03 s |
| API Node max RSS | 1,961 MiB | 1,730 MiB | 1,740 MiB |
| PostgreSQL CPU including Seed | 128.09 s | 163.09 s | 125.49 s |
| PostgreSQL cgroup peak | 883 MiB | 780 MiB | 783 MiB |
| Verified artifacts | 20/20 | 20/20 | 20/20 |

The 0.381 s observed PUT p95 improvement was 13.9%. The measured encoding stage used 18.4% less median thread CPU. Responses had identical lengths per Editor across all three implementations. The longer server write-to-finish interval includes socket backpressure and callback scheduling. There was one cold-process wave per arm, so repeatability of the client percentiles remains unmeasured. All three original 2 s edit-to-ready gates failed.

The rejected experiment kept a string per frozen Rule, Zone or Object, then joined the individual strings and encoded the full response. That moved work to string assembly and UTF-8 materialization. Its real HTTP stage and PUT were both slower. The selected implementation copies contiguous encoded collections into the outgoing Buffer.

## Differential and measurement details

A separate disposable Full Estate exercised the selected build with four Editors, each issuing a create and an edit. The probe fed the exact successful PUT object to both encoders, alternated their order and compared every UTF-8 byte before returning the response. All 16 pairs matched. All eight immediate GETs matched the PUT as complete JSON values, every reused token returned 409, and all 21 persisted audit hashes and links verified. Six additional full-response comparisons exercised a shorter visibility projection, a changed middle row with the same first row, reversed order, a mutable nested array and empty selections. The three waves also had matching audit event contents per Editor after accounting for generated IDs, times and their hash chain. All 41 original chain entries verified in each wave.

| Paired encoding and UTF-8 conversion | Reference median thread CPU | UTF-8 blocks median thread CPU |
| --- | ---: | ---: |
| ASCII comments, eight pairs | 37.99 ms | 27.59 ms |
| Unicode comments, eight pairs | 78.43 ms | 31.02 ms |

The paired figures include materialization of the outgoing bytes. The HTTP stage uses a common boundary from release of the write slot through entry to the raw response write. It includes Fastify handling. Immediately after that boundary the diagnostic preloader also counts bytes, which adds a UTF-8 length scan for string responses. The separate paired probe compares the encoders without that hook. The client times end at the ready summary. The historical harness fetches and verifies the immutable artifacts after the wave.

Each arm used the [existing Windows runner](../../preview-guard-3d360a0d/prepare.py) in wave mode with its Windows Heavy lock, a fresh internal network and a fresh tmpfs PostgreSQL instance. The runner, client, Seed, API launcher and statement collector had identical hashes in the three arms. The API and database each had 2 vCPU and 4 GiB. The Seed had 2 vCPU and 6 GiB and exited before the client started. The client had 2 vCPU and 3 GiB. All roles had zero swap and zero OOM events. API and database CPU cover their full container lifetimes. Timing-wave quantiles use nearest rank. Paired encoding CPU medians use the arithmetic mean of the two middle samples. [Per-Editor timings](samples.csv) and [image IDs, raw-log hashes, resource counters and byte comparisons](evidence.json).

To reproduce the timing, build each application image from its source and add the same [Node preloader](stages.mjs) to each image at `/app/put-probe.mjs`. Set `NODE_OPTIONS=--import=/app/put-probe.mjs` in both diagnostic images. The preloader instruments the API main thread. Prepare a new directory per arm with `python docs/performance/preview-guard-3d360a0d/prepare.py <directory> wave`, then run `python <directory>/run.py full <image-id>` on the Windows host. For the selected build's [differential](differential.mjs), use `preview-windows-cd41f5e2/prepare.py <directory> --warm-only`, copy the module over `<directory>/harness/apps/server/bench/warm-follow-up.mjs` and run the same runner against the product image.

The final TypeScript build, web bundle, scoped ESLint and Prettier checks passed. Three unit tests covered the encoder and Rule admission. Twenty-one PostgreSQL tests covered Rule routes, Folder projections and Rule hit visibility. The compiled route and encoder from the measured product and final build had identical JavaScript syntax trees. The disposable containers and networks were removed and the Windows Heavy lock could be reacquired.
