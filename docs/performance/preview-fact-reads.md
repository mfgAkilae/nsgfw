# Preview fact reads (#128)

The Docker A/B used base `673c73b5` and a 2,048-Zone fixture on the Mac.
The full pinned translation and selective workspace projection both matched the
compatibility view via `deepStrictEqual`. The workspace query reads inventory
and the internal address space. Existing view grants are covered by the
PostgreSQL regression suite.

At 0.1 PostgreSQL vCPU, using two concurrent readers in each of three waves:

| Read | Compatibility view | Fact read |
| --- | --- | --- |
| Full translation | 6/6 statement timeouts | 6/6 completed in 1,028–1,613 ms |
| Workspace projection | 200–698 ms | 1–15 ms |

The HTTP boundary probe used two editors per case, 0.5 PostgreSQL vCPU and
1.5 API vCPU. Each arm had six completed samples and no errors or timeouts.
Both client runs exited 1 on latency thresholds.

| Touched NSGs | Baseline p95 (ms) | Fact-read p95 (ms) |
| --- | ---: | ---: |
| 1 | 2,623 | 1,832 |
| 200 | 1,908 | 2,027 |
| 201 | 1,994 | 1,199 |

API cgroup peak went from 383,692,800 to 348,557,312 bytes. PostgreSQL's
reported lifetime peak was 303,185,920 bytes in both arms of the shared
container. The OOM flags were false.

The 200-NSG case missed the 2 s target. Two samples per case leave the
latency effect at 200 NSGs uncertain. Earlier [GitHub run 46216659557](https://github.com/mfgAkilae/nsgfw/actions/runs/46216659557)
logged 300 full-estate attempts with 150 HTTP 500s, 150 client timeouts and
zero validated previews. Full-estate acceptance at 20 concurrent editors
and production sizing for PostgreSQL and the API remain open. Standalone
worker sizing still needs a Commit or Deployment-plan measurement.
