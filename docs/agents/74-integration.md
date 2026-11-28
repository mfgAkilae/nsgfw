# Existing NSG import and retirement

Integration base: released main `9efc8057` and reviewed import fix `7a8b2519`.

A pinned retired subnet and NSG are the first ownership check during normal onboarding. The Editor needs current access to the retired Zone’s parent, and the tool’s own subnets remain excluded. A different association or evidence of attachment elsewhere blocks reuse. A matching pair keeps its managed NSG name. Its observed deny rules do not enter the Change set as imported Rules.

For a legacy subnet, an exclusive NSG keeps its identity and receives the managed markers. A shared NSG stays in place for its other consumers while the target subnet switches to a new NSG. The Change set captures the source once per NSG. The wide onboarding form exposes the source, import options and notes. Disabling preservation removes inherited defaults. The ready Preview compares effective traffic and records the author and time for each blocking-note acknowledgement. A changed source requires a scoped decision on the new revision.

The import Preview loads the pinned translation and its engine version. Review and Commit use the deployment paths and current administrative additions from #98. The import tests in `apps/server/test/versions.db.test.ts` exercise the REST endpoints, source and subnet readback, drift, and takeover with mock ARM. The onboarding Playwright suite covers adoption, replacement and scoped retirement followed by regular onboarding.

## Release ordering for Main

Released main ends at migration 017. Recovery 019 is in the reviewed import lineage. Integrate the #71/#73 delivery before running 021 in a shared database: the migration ledger must contain 020-write-order and 020b-write-order-cycle before 021-zone-import and 021b-import-review. Applying 021 first would put the later addition of 020 behind an already-applied migration.

When combining the workers, preserve the #73 send permit immediately before each PUT, including a retry after baseline readback. Preserve the #71 Environment lease check on checkpoint writes. Source NSG and subnet verification must complete before a shared association changes. A worker taking over an inflight write must first read its result and skip the PUT if it already succeeded. Keep the settle sweep active until dependency reconciliation completes. Re-run both workers’ recovery suites against the combined tree, including lease loss after send and a blocked successor during settle.
