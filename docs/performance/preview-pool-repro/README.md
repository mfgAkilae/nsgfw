# Issue 128 Rule PUT pool saturation

The focused reproduction used the same Windows Docker Desktop Linux Engine, container limits and 20,000-Zone database fixture as the prior [Evidence Branch](https://github.com/mfgAkilae/nsgfw/tree/d62d5302/docs/performance/windows-128). It ran one wave of 20 independent Editors with 1 affected NSG each. All normal authentication, scope, Revision, result and persisted artifact assertions stayed in place. The [diagnostic API entrypoint](diagnostic-api.mjs) used a local Fastify hook to record allowlisted error messages and stack frames without headers, bodies, credentials or query parameters.

## Root cause

On Tree `b3da5337334c013ee3bc0ee2bf9d7ce91a7be920` the wave reproduced 10 empty HTTP 500 responses. All ten matched the node-postgres pool error `timeout exceeded when trying to connect`. The stack ran through `pg-pool` and Kysely `PostgresDriver.acquireConnection`. The current pool has a 3-second connection-acquire timeout and uses node-postgres's default ten connections. The affected Requests failed while acquiring a Connection. The captured stack ends inside the Kysely Runtime Driver and does not distinguish which call site asked it for a Connection.

The same wave accumulated 7.521 s of SQL execution across 20 baseline reads from `rule_base_value`, 4.479 s across 10 pinned Preview reads and 3.859 s across 17 advisory lock calls. These cumulative database times overlap and cannot be added to a Request's latency. Sampling also captured active queries and idle-in-transaction backends, alongside occasional advisory and transaction-ID waits. The logs support saturation under competing work and do not isolate a single Lock as its cause.

Successful PUTs took 4.771–5.481 s before Preview polling. Ready arrived another 3.598–12.253 s later. The acquire timeout explains the empty HTTP 500s and increases the failure-inclusive percentiles. The time after a successful PUT explains much of the observed median and requires separate analysis. The full benchmark's 144 failures share the same endpoint and status, but the original run did not collect exceptions for each failure.

## Change

After the existing authentication, role and schema checks, the Rule PUT route admits up to four active workspace edits and queues up to 20. The FIFO handoff runs in `finally`, including when the normal edit path fails. Excess Requests receive HTTP 503 and `Retry-After: 1` before starting a draft mutation. A disconnected client does not start queued work once its response stream is destroyed. The existing workspace transaction still rechecks grants, locks, Recovery and edit Tokens. Other exceptions continue to use the existing handler. This protects shared Pool capacity on one API replica during these writes. Pool and query deadlines, receipt behavior, DB grants and the Preview worker pool retain their existing behavior.

## Reproduction

Reuse the runner and Recovery setup module from the Evidence Branch, with Harness commit `6c92c41e`. Overlay [focused-client.mjs](focused-client.mjs) as `preview.mjs` and [diagnostic-api.mjs](diagnostic-api.mjs) as `api.mjs`. Run the local runner with its full profile to retain the fixture and resource limits. The overlay restricts the client to one wave and one case. Run [check-wave.py](check-wave.py) on each run's timestamped `client.log` to assert 20 unique successful samples. The dedicated check judges correctness. The unchanged latency SLO check still runs in the client.

## Results

| Build | Correct artifacts | HTTP 500 | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| Original | 10 / 20 | 10 | 17.734 s | unbounded |
| With Rule PUT admission limit | 20 / 20 | 0 | 19.127 s | 30.106 s |

The same checker exited 1 on the [original REST output](baseline/client.log) and 0 on the [fixed REST output](fixed/client.log). The API recorded no errors in the fixed wave. No client deadline or OOM was observed. The fixed client still exited 1 for the unchanged 2 s latency target. The number of successful previews doubled, and these single waves do not establish a same-workload latency improvement. The standalone worker was outside both runs. The runner removed the isolated containers and networks after each run.
