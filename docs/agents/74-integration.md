# Existing NSG import and retirement

Integration base: released main `9efc8057` and reviewed import fix `7a8b2519`.

A pinned retired subnet and NSG are the first ownership check during normal onboarding. The Editor needs current access to the retired Zone’s parent, and the tool’s own subnets remain excluded. A different association or evidence of attachment elsewhere blocks reuse. A matching pair keeps its managed NSG name. Its observed deny rules do not enter the Change set as imported Rules.

For a legacy subnet, an exclusive NSG keeps its identity and receives the managed markers. A shared NSG stays in place for its other consumers while the target subnet switches to a new NSG. The Change set captures the source once per NSG. The wide onboarding form exposes the source, import options and notes. Disabling preservation removes inherited defaults. The ready Preview compares effective traffic and records the author and time for each blocking-note acknowledgement. A changed source requires a scoped decision on the new revision.

The import Preview loads the pinned translation and its engine version. Review and Commit use the deployment paths and current administrative additions from #98. The import tests in `apps/server/test/versions.db.test.ts` exercise the REST endpoints, source and subnet readback, drift, and takeover with mock ARM. The onboarding Playwright suite covers adoption, replacement and scoped retirement followed by regular onboarding.

## Release ordering for Main

The combined worker includes #70/#71 recovery at 017a/017b and #99 settings at 018. Main adds #89 at 019 before rollout. The migration ledger then applies 020-write-order, 020b-write-order-cycle, 021-zone-import and 021b-import-review in order.

Adoption and replacement read the original source policy and associations before obtaining the send permit. The permit checks dependencies and Crossing Settle in the database. The final inventory-generation and lease check follows the permit. Confirmation and removal of the original shared-source baseline use one lease-fenced transaction. A replacement worker first reads the target and confirms an already successful write without a second PUT.

The takeover regression in `apps/server/test/versions.db.test.ts` expires the lease after the mock provider accepts each PUT. Before the next worker runs, the test reads the inflight row, original NSG policy and subnet association from PostgreSQL. It checks one PUT per target after recovery. The interrupted-opener regression compares the second sending audit timestamp with the Crossing deadline. The upgrade test in `packages/db/test/audit-log.db.test.ts` stops at 020b, checks that the import table is absent, then applies 021/021b and verifies the restricted grants.
