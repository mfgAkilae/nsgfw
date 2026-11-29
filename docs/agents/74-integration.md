# Existing NSG import and retirement

Integration base: released main `9efc8057` and reviewed import fix `7a8b2519`.

A pinned retired subnet and NSG are the first ownership check during normal onboarding. The Editor needs current access to the retired Zone’s parent, and the tool’s own subnets remain excluded. A different association or evidence of attachment elsewhere blocks reuse. A matching pair keeps its managed NSG name. Its observed deny rules do not enter the Change set as imported Rules.

For a legacy subnet, an exclusive NSG keeps its identity and receives the managed markers. A shared NSG stays in place for its other consumers while the target subnet switches to a new NSG. The Change set captures the source once per NSG. The wide onboarding form exposes the source, import options and notes. Disabling preservation removes inherited defaults. The ready Preview compares effective traffic and records the author and time for each blocking-note acknowledgement. A changed source requires a scoped decision on the new revision.

The import Preview loads the pinned translation and its engine version. Review and Commit use the deployment paths and current administrative additions from #98. The import tests in `apps/server/test/versions.db.test.ts` exercise the REST endpoints, source and subnet readback, drift, and takeover with mock ARM. The onboarding Playwright suite covers adoption, replacement and scoped retirement followed by regular onboarding.

## Release ordering for Main

The combined ledger applies 017a/017b for Deployment recovery, 018 for Admin settings, 019 for policy settings, 020/020b for Crossing write order, 021/021b for Import, and 022/022a for regional prechecks and attempts. Apply 023 for shared Change sets after 022a. Drain the previous serving replicas before enabling invitations as described in the README. Migration 022 grants existing publishers SELECT on `nsgfw_instance.id` for the planned NSG ownership tag. Grant this column to fresh API roles when provisioning the database. Migration 022a expires existing leases and requires the regional worker capability on the next claim.

The Commit and Deployment prechecks compare each adoption target and its associated subnet, or the replacement subnet and its original shared NSG, against the reviewed associations. Each PUT checks its resource ETag. Inside the authenticated transport, the worker checks the lease, Crossing waits and scoped inventory generation, reserves regional capacity, and records the sending intent. It checks the dispatch conditions again after audit delivery. Confirmation and removal of the shared-source baseline use one lease-fenced transaction.

The takeover regression expires the lease after the fake provider accepts each PUT. Before recovery it checks the inflight row and original association. After readback it checks one provider PUT and one closed regional reservation per written target. The upgrade test checks the migration ledger and restricted grants, and verifies the handoff from a worker that only supports Crossing write order.
