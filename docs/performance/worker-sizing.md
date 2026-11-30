# Deployment Worker sizing

The Compose installer caps the separate Deployment Worker at **2 vCPU and
4 GiB**, with swap disabled for that container. A single publisher in one Environment completed a Deployment at the
design size under these limits. Smaller limits and concurrent Deployments
have yet to be measured.

| Full-estate run | Result |
| --- | --- |
| Estate | 20,000 Zones, 10,000 Rules, 10,000 Objects |
| Deployment | 201 confirmed NSG writes, 40,000 distinct final readbacks |
| Worker memory peak | 445.29 MiB, zero OOM events |
| Worker CPU | 157.175 CPU-seconds, five throttled periods |
| Worker launch to verified completion | 63 min 38.875 s |

The client published Version 2 through REST, checked that the Deployment was
queued, then started the Worker. The Worker ran Stage 2, dispatched the writes
and verified the final state. The client matched each write to its Audit
receipt, PostgreSQL checkpoint and provider state. Final readbacks shared one
Subscription and its normal ARM read limiter.

The run used Docker Desktop Linux containers on Windows, PostgreSQL 17 and
local Entra and ARM fixtures with synchronous writes. It used application
commit `685b7c4a` (schema 034). The JSON records the image digest, container
limits, resource counters, outcome and raw log hashes. [Measured run](worker-sizing-windows-full.json)
· [Reproduction procedure and harness revision](https://github.com/mfgAkilae/nsgfw/blob/58c034e7fc4efb6e15a69f6a2dba867f5b6ce2f2/docs/performance/worker-sizing.md#reproduce)

The API serves concurrent edits and runs Preview in its own threads. Its
size, and the Terraform installer's combined API/Worker container, follow the
[Preview slot measurement](preview-slots-29cb5350/README.md).
