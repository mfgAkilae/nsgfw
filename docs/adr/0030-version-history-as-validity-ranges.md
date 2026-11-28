# Store Version history as validity ranges and retain committed operations

Status: **PROPOSED**. The storage decision awaits map owner confirmation in [issue #44](https://github.com/mfgAkilae/nsgfw/issues/44).

A reader must be able to reconstruct any committed Version, including the inventory used for translation. A Revert also needs to know which edits a Commit contributed and who made them. These questions have different access patterns.

## Proposed decision

Store successive values of each stable key with a half-open range of global Versions. Retain the ordered operations of the committed Change set revision alongside the Version. Keep observed inventory per Environment independent of recorded history. Preserve each Approval and the exact immutable Preview artifact it references. Publish the Version, its interval changes and its source revision together in one serialized transaction.

This representation supports the inventory and pinning rules in [ADR 0020](0020-versions-record-the-azure-inventory.md), the Rebase and Approval rules in [ADR 0007](0007-isolated-change-sets-with-optimistic-rebase.md) and the layout rules in [ADR 0021](0021-folders-are-layout-outside-approval-and-rule-conflicts.md). The [data model](../design/data-model.md) describes the reads and publication boundary.

## Considered options

The [prototype](https://github.com/mfgAkilae/nsgfw/tree/e88053ad9c3f6fac21f92db6b3a5782cf07655f8/prototypes/version-storage) compared three layouts on the same 16 Versions. Full snapshots made historical reads simple and used 643.8 MiB. Deltas used 69.1 MiB and required finding the last edit for each key. Validity ranges used 67.4 MiB and directly selected the rows visible at each Version. Comparing V4 with V16 took 134 ms for snapshots, 391 ms for deltas and 137 ms for ranges. With ranges, retained operations cut the 60-key Revert read from 161 ms to 0.51 ms. See the [measured results](https://github.com/mfgAkilae/nsgfw/blob/e88053ad9c3f6fac21f92db6b3a5782cf07655f8/prototypes/version-storage/RESULTS.md).

## Consequences

A sparse Commit shares unchanged rows across Versions. A change to every generated rule name still needs a replacement row for each name. Writers must close and insert intervals atomically and prevent overlaps for each key. The measurements cover warm single-reader queries over bulk-loaded synthetic history. Online write cost, concurrent latency and long-term storage remain unmeasured.
