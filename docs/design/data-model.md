# Data model

## 1. Versions and Change sets

[ADR 0030](../adr/0030-version-history-as-validity-ranges.md) proposes the storage shape for [issue #44](https://github.com/mfgAkilae/nsgfw/issues/44). The storage decision awaits map owner confirmation. The complete catalog belongs to [issue #45](https://github.com/mfgAkilae/nsgfw/issues/45).

### Reading one Version

Each Commit publishes one Version in the instance-wide sequence. Its header identifies the producing engine version. For each stable key, a row records its value from its first Version up to, and excluding, the Version that replaced or removed it. An open end means the value is current. For example, a membership added in V4, removed in V7 and restored in V9 has ranges `[4, 7)` and `[9, ∞)`. A V7 or V8 read finds no member. Readers select one committed Version and use it for every historical lookup.

The same visibility rule covers:

- The Rule base and settings, including Rules, Objects, Zones, Internal address space, Folder IDs, names and positions, and each Rule's order and Folder.
- The Azure inventory recorded for translation, keyed by Environment and resource or fact identity.
- Generated NSG rules, including their Managed NSG, identity, name, priority and content. ASG state includes each ASG object's Managed ASG per VNet and its individual membership entries.

The observed Azure inventory advances independently per Environment. A Change set starts with its base Version's inventory. When it first references a resource missing there, its revision pins the observed facts. If those facts change, a new revision preserves the new pin and the earlier Preview remains readable. At Commit, the new Version takes the pins, the changes authorized through Adopt and observed changes that affect no translation. An Import snapshot of existing NSGs belongs to its onboarding Change set. Write planning also consults the Deployed state and current peering observations. [ADR 0020](../adr/0020-versions-record-the-azure-inventory.md)

### From edits to Approval

A Change set revision identifies a base Version and an ordered sequence of operations. Each operation records the stable target ID, arguments and edit author. A placement records its neighbours and Folder separately from the Rule's fields. Replaying the sequence on its base reconstructs the candidate. A Rebase advances the revision even when the operations stay the same.

For Rebase, look up the edited IDs at base and head and check intervening committed operations. An entity edited and then returned to its base value still counts as touched. Edits to the same Rule, Object or Zone conflict at entity granularity. Placement also needs the order check for overlapping Rules with opposing actions. Folder edits and placement use the distinct conflict and resolution rules in [ADR 0021](../adr/0021-folders-are-layout-outside-approval-and-rule-conflicts.md).

Cache Preview results by Change set revision. A calculation for a superseded revision cannot supply the current Preview. Each Approval records the immutable artifact the approver saw for that Affected Zone. On Rebase, compare its ordered traffic-significant rule content with the new Preview, allowing name and priority changes that preserve that content. Account for Zones gained or lost. Record a new Approval when one is required and preserve the earlier evidence. Author edits and Folder-only edits follow their existing reset and retention rules. [ADR 0007](../adr/0007-isolated-change-sets-with-optimistic-rebase.md) and [ADR 0021](../adr/0021-folders-are-layout-outside-approval-and-rule-conflicts.md)

### Publishing a Version

Run stage 1 pre-checks outside the serialized section when they apply. Inside it, recheck that the Change set's base is still the latest Version. A stale base must go through Rebase before publication. In one transaction, insert the Version header, close the previous intervals for changed or removed keys, insert new values and link the committed revision with its operations. Removal only closes the interval. Enforce disjoint intervals per key, including closed intervals. A reader can then see either complete Version across all components. Deployments track their own progress after publication. [ADR 0022](../adr/0022-a-version-exists-from-its-commit-and-deployments-plan-from-the-deployed-state.md)

### Historical reads

| Request | Data the reader needs |
|---|---|
| Compare Versions | Join the two visible states by stable key to find added, changed and removed values, including generated changes. |
| Restore | Compare the selected Rule base, settings and layout with the head and prepare edits on the head. Keep the head's adopted inventory. The Author selects Zone removals or re-creations separately. |
| Revert | Start with the selected Commit's operations. Compare touched keys before the Commit, at its result and at the head. Inspect current placements when restoring a removed Folder. Zone removal or re-creation also needs the Author's choice. A Re-translation has no Rule base edits to undo. |
| JSON export | Read one Version's Rule base, settings, layout and generated NSG names and priorities together. The prototype's JSON shape is illustrative. |
| Re-translation | Read the Rule base and its recorded inventory, identify the engine version and use previous generated state to preserve stable names and priorities. |

### What the prototype measured

The [draft schema and reproduction instructions](https://github.com/mfgAkilae/nsgfw/tree/e88053ad9c3f6fac21f92db6b3a5782cf07655f8/prototypes/version-storage) cover 10,000 Rules, 20,000 Zones and 10,000 Objects. All three layouts agreed at nine sampled Versions. Across 16 Versions, recorded inventory occupied 697,664 snapshot rows or 45,004 validity rows. A sparse Commit added about 565 history rows in this fixture. Changing every generated name added 80,000 rows.

The [full results](https://github.com/mfgAkilae/nsgfw/blob/e88053ad9c3f6fac21f92db6b3a5782cf07655f8/prototypes/version-storage/RESULTS.md) report size and time for each layout. On validity ranges the Restore read took 142 ms, JSON serialization 222 ms and the Re-translation input read 23 ms. These are warm single-reader PostgreSQL medians. The fixture used synthetic payloads and four generated rules per Zone. It exercised database reads and sample Approval comparisons. Translator CPU, client transfer, online Commit latency, WAL, vacuum and latency at 20 concurrent administrators remain outside the measurements.
