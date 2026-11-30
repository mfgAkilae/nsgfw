# Issue 128 native API replica sizing

Both arms ran the unmodified shipping candidate `69868fd83e5b3fbd4ce91e62962878c39a0449ed`, built with TypeScript. Neither arm used the experimental Preview changes. The run held one Mac Heavy lane. The 36 GiB arm64 host reported 70% system-wide memory free before both arms, with 14 logical cores. PostgreSQL 17.11 and Node 24.22.2 ran natively. Each replica used the four Rule PUT admission slots and two Preview worker slots from the product defaults. No separate Worker service ran.

## Method

Reuse the [native fixture and artifact client](native-validation.md) with one wave of 20 independent Editors, one affected NSG, and 20,000 Zones, 10,000 Rules and 10,000 Objects. Clone the same seeded PostgreSQL database for each arm within a single disposable, loopback-only cluster. Run one arm at a time. In both arms the existing client connects to one local streaming HTTP proxy. The proxy round-robins PUTs independently of reads and forwards the original method, path, headers, body and response. API replicas connect to the same arm database under replica-specific PostgreSQL application names. The fixture uses local identity and no live provider.

Temporary observer triggers record each claim token change, lease renewal and artifact insert in the same database transaction. The same triggers run in both arms. After the client checks the artifacts, query unique Change set Revisions, lease tokens and stored ready artifacts, and check for orphaned requests. Log per-replica HTTP status totals. Sample all API process RSS values together using `ps` every 100 ms. Read individual maximum RSS and process CPU from Node at shutdown. These native process measurements include Preview threads. Sample PostgreSQL activity every 250 ms and collect per-database `pg_stat_statements` deltas during the timed wave. The fixture triggers and sampler contribute overhead to both arms.

## Results

| Measurement | One API replica | Two API replicas |
| --- | ---: | ---: |
| Preview slots in total | 2 | 4 |
| Verified persisted artifacts | 20/20 | 20/20 |
| HTTP PUTs by replica | 20 × 200 | 10 × 200 each |
| All proxy responses | 1,765 × 200 | 609 and 608 × 200 |
| Unique claim tokens / artifact inserts / pending requests | 20 / 20 / 0 | 20 / 20 / 0 |
| Completed artifacts by replica | 20 | 10 and 10 |
| Edit to ready p95 | 12.26 s | 8.47 s |
| Edit to ready median | 8.75 s | 6.56 s |
| PUT p95 | 1.58 s | 1.36 s |
| API cumulative CPU, by process | 32.35 s | 23.99 s and 23.78 s |
| API exact peak RSS, by process | 2.65 GiB | 2.37 and 2.40 GiB |
| API simultaneous peak RSS, sampled sum | 2.62 GiB | 4.65 GiB |
| API peak CPU, sampled sum in logical core equivalents | 2.92 | 6.20 |
| Proxy cumulative CPU / peak RSS | 1.01 s / 0.21 GiB | 0.95 s / 0.22 GiB |

There were zero timeouts and HTTP errors. The one-replica arm recorded 223 lease renewals. The two-replica arm recorded 149 and 147. Every claim, insert and stored ready artifact corresponded to a distinct revision, and the proxy sent half the PUTs to each replica. Timings are in the [per-Editor sample CSV](native-api-capacity-samples.csv).

The largest PostgreSQL elapsed-time cost in both arms was the fresh deployed-state query. Its 20 calls rose from 6.92 to 8.37 cumulative SQL seconds with two replicas. Pinned translation calls rose from 3 to 6, taking 3.24 and 4.34 cumulative seconds. These SQL times overlap. The activity sampler found I/O waits on 18 backend observations over 43 samples in the first arm and 24 over 29 samples in the second. It saw no active lock waits in either arm. Up to four PostgreSQL backends in the two-replica arm were active with no recorded wait at one sample. The observations point to heavier concurrent reads and repeated cold translation loading. They do not establish sustained PostgreSQL CPU saturation.

Two replicas reduced observed p95 by 31%, with one wave per arm. Memory headroom remained, but CPU headroom for four replicas was unproven. A straight-line doubling of the sampled two-replica API peak would use about 12.4 of the host's 14 logical cores before PostgreSQL and proxy work. This is a screening estimate, not a four-replica performance prediction. The run stopped at two replicas. The result is native replica scaling evidence. The 2 s design target remains unmet, and this run makes no claim about container quotas, separate Worker sizing or final acceptance.
