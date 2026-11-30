# Issue 128 published Rule Base reuse

The normal Rule PUT assembles the committed base for edit validation, scope resolution, operation ordering and the workspace response. The Preview worker separately reads the draft's pinned base to replay operations, validate the candidate and compute the persisted artifact. Each read returned the Rules, placements, Zones and Objects for the entire Version. The earlier [native wave](native-focused.md) recorded 40 reads for 20 one-NSG edits.

On a diagnostic replay of the earlier product, timing around the PUT code showed the following across 20 creates. The API did full-instance projections for this fixture. These timings overlap with other requests and omit admission, transaction entry and JSON serialization.

| PUT stage | Median | p95 |
| --- | ---: | ---: |
| Load and assemble published base | 331 ms | 830 ms |
| Plan and validate Rule operations | 201 ms | 225 ms |
| Load pinned workspace facts and assemble inventory | 197 ms | 424 ms |
| Resolve Audit scopes | 95 ms | 108 ms |
| Build workspace response inside the transaction | 5 ms | 11 ms |

The scoped path checks visibility before an edit that references existing Rules and projects the resulting workspace from the current draft and roles. The profile offers no timing claim for scoped users. Rule Base reuse targets both loads and avoids changing response shape, placement or the access projections.

## Invariants and rollout

The release integration adds `039a-rule-base-generation` after Folder history. The database updates the stamp with the first Rule Base write in a transaction. Later statements in the same bulk publication keep that stamp, and the writer bypasses the cache for the rest of the transaction. Version publication already holds its advisory lock before writing Rule Base rows. Other DML tries the same lock before changing rows and returns SQLSTATE `40001` on contention, so a privileged refill after TRUNCATE can roll back and release its exclusive table lock. The stamp commits or rolls back with the data.

The reader resolves the normal Rule Base relation in the current transaction, acquires its ordinary read lock, and checks the exact relation's column grants and row security. The marker, Instance and Recovery rows come from that relation's namespace. A read-committed miss checks the marker before and after loading. The Preview worker reads inside its repeatable-read transaction. Keys also bind Version, Tenant, database role, relation storage, server start and Recovery markers.

The API connection pool and each Preview worker retain at most one frozen base for up to 60 seconds, under a 64 MiB estimated retention budget each. If the stamp or required grants are absent, row security applies, or Recovery is active or pending, the reader falls back to the original query. Migration 039a carries explicit table-read grants forward. The serving-role grant script covers new installations. Publication and scope checks still run in their existing transactions. Draft operations, token selection, access grants, observations, policy and the workspace's hit projection still read their current sources. The workspace copies collections it may mutate before replaying draft operations.

## Focused comparison

The measurements below predate the 039 integration and are retained as performance evidence for the earlier implementation. The comparator is the candidate wave from the [prior native report](native-focused.md), based on `4f7299ae` with 20 independent editors and one affected NSG per edit. The follow-up used the same fixture, machine, native Node and PostgreSQL versions, 20,000 Zones, 10,000 Rules and 10,000 Objects, stock two-thread Preview pool, a fresh loopback cluster per wave and the same acceptance client and persisted artifact assertions. Only the diagnostic statement selection was extended to print the broad Rule Base query even when it fell out of the top three. The reported elapsed time ends at the ready response. The client verifies the persisted artifact's identity and contents after the wave.

| Stage | Prior median / p95 | Follow-up median / p95 |
| --- | ---: | ---: |
| Edit to ready | 11,297 / 16,607 ms | 9,865 / 14,897 ms |
| Rule PUT | 5,161 / 8,601 ms | 4,530 / 7,168 ms |
| PUT response to ready | 6,076 / 8,005 ms | 5,374 / 7,681 ms |
| PUT response to worker start | 4,863 / 6,900 ms | 4,209 / 6,542 ms |
| Worker load | 378 / 1,162 ms | 288 / 986 ms |
| Lease renewal, materialization and compute | 774 / 887 ms | 766 / 859 ms |
| Worker persistence | 26 / 32 ms | 26 / 42 ms |

Both waves verified 20/20 artifacts with zero HTTP errors or timeouts. The follow-up wave recorded 2 full Rule Base reads totaling 216 ms in PostgreSQL, down from 40 calls and 9,184 ms. It recorded 42 generation checks totaling 1 ms. Deployed-state reads remained at 20 calls and totaled 5,438 ms. The earlier follow-up wave, before the diagnostic query filter was widened, also verified 20/20 and measured 14,824 ms ready p95. [Sample timings](native-rule-base.csv)

The 2 s design target remains unmet. PUT alone reached 7.17 s at p95. After PUT, the wait for a worker remained the largest component. Within the worker, materialization and compute remained longer than database loading. The 300-sample run was deferred.

The workspace TypeScript build, web bundle, scoped lint and formatting passed. Sixteen tests across four PostgreSQL files passed, including historical Version and scope changes, restricted-role fallback, Preview loader compatibility, Folder upgrade and co-editor publication. Each local PostgreSQL lane shut down and released the shared Mac lock.


## Release integration checks

The populated 039 upgrade keeps the existing ledger and appends one entry. Local PostgreSQL tests exercise a 10,000-Rule Version under restricted roles, including an RLS policy that exposes one Rule, a warm repeat read with the normal table lock, shadow relations on the search path, legacy column grants, a repeatable-read snapshot across another transaction's commit, and rollback after multiple writes. The split-role installer grants only SELECT on the marker to serving roles. Engine transition tests use local fake transports and exercise actual API publication. Direct and compatibility Translation reads retain a null engine stamp while a Version is pending, and the Preview cache bypasses that Version.

The integration was verified for correctness. The latency wave was not repeated after the namespace and transaction checks changed, so the earlier timings do not establish a new release p95.
