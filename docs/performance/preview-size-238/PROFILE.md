# Issue 238: the Preview of 2,000 moving interfaces and 200 changed NSGs by part

[#230](../nsg-nic-barriers-230/MEASURE.md) brought the write plan of this wave from 165 MB to 4.0 MB in the engine benchmark and 5.6 MB in the harness. The whole Preview was still 16.8 MB, and the same wave without NSG writes 9.99 MB. This page splits that artifact into its parts, records the change that brings it under the 10 MB Preview budget, and shows that every persisted artifact still matches the uncached oracle.

## Scenario and method

[profile.mjs](profile.mjs) builds the wave of the #230 harness ([member-estate.mjs](../member-steps-209/repro/member-estate.mjs), variant `app-asgs`) in memory: the 20,000 lab Zones and 10,000 Rules of #128, the member VNet with an app Zone whose NICS interfaces move from asg-blue to asg-green, and SPOKES Zones whose subnets support no ASGs, so their NSGs list blue's IPs through the IP fallback and change with the move. It runs `computeDraftPreview`, the function the Preview worker and the uncached oracle both call, and prints the bytes of the JSON of each part.

```sh
corepack pnpm exec tsc -b
node docs/performance/preview-size-238/profile.mjs 2000 200   # NICS SPOKES [LAB, default 20000]
node docs/performance/preview-size-238/profile.mjs 2000 0
```

On main the write plan of this wave still holds the 800,000 edges that #230 removes, so the plan bytes below come from the #230 harness ([waves.json](../nsg-nic-barriers-230/waves.json) on its branch, wave `after-full-2000-appasgs-s200-b`). Every part outside the plan is independent of #230: the script's `preview` part is 11,195,328 bytes, the same byte count the harness read from the API; without spokes the script's whole artifact is 9,994,796 bytes against the harness's 9,994,889 for the API response, which wraps the artifact.

Windows developer host (Endorian), Node 25.4, 1 December 2026, base `81b36266`.

## The 16.8 MB artifact by part

| Part | Bytes | Share | What it holds |
| --- | ---: | ---: | --- |
| `plan` (#230) | 5,574,019 | 33.2% | writes 3,856,237; barriers 1,145,242; steps 572,497; edges 2 |
| `preview.nsgs` | 6,029,875 | 36.0% | the rule changes of the 200 spoke NSGs |
| `preview.managedAsgs` | 2,824,619 | 16.8% | blue and green before and after, every member as a full workload |
| `preview.usage` | 2,338,462 | 13.9% | limit counts of all 20,202 NSGs of the Version |
| `preview.affectedZoneIds` | 2,302 | | the 200 spoke Zones |
| `edits`, `status`, `toolPaths`, `preview.associations` | 279 | | |
| **Artifact** | **16,769,676** | | |

The plan is the write order (#230). The NSG content is `preview.nsgs`. The translation output besides the NSG content is `managedAsgs`, `affectedZoneIds` and `usage`; `usage` is the only coverage-like part, the per-NSG limit counts. The artifact holds no Rule coverage.

**Per NSG entry.** Each spoke NSG entry is 30,144 bytes: one `changed` row of Rule r-spokes (29,963 bytes). Its `before` side is 29,527 bytes, of which 29,144 are the source list of blue's 2,001 IPs; its `after` side lists the one IP that stays in blue (399 bytes).

**Repeated lists.** The 200 entries carry 200 address lists of more than one entry, all the same list: 5,828,800 bytes, 96.7% of `preview.nsgs`, for 29,144 bytes of distinct content.

**Managed ASGs.** Each changed ASG lists its members before and after, about 704 bytes per member: blue 2,001 before and 1 after, green 1 before and 2,001 after. The part grows by about 1.4 KB per moving interface and does not depend on the NSGs.

**Usage.** One entry per NSG of the Version, of which 200 belong to the changed NSGs (49,091 bytes). No reader uses the others: the console does not show usage, and the projection only filters it.

## Change

`computeDraftPreview` now stores the Preview part of every artifact in a compact form (`packages/engine/src/preview-lists.ts`):

* An address list of at least 32 entries that two or more NSG rows repeat is stored once in `preview.addressLists`; the rows name it as `{ "list": <index> }`. Shorter lists and lists that appear once stay in their row.
* `preview.usage` keeps the counts of the NSGs the Preview changes or associates.

Readers resolve the lists: the console's Preview list (`apps/web/src/preview-lists.ts`), the Approval comparison (`scopePreview` puts each list back into its row on the server), and migration 035, which reads stored artifacts. The read projection keeps only the lists that visible NSG rows name and numbers them anew in the order the rows use them, so a reader sees neither IPs of NSGs it cannot read nor how many lists those NSGs hold. Artifacts stored before this change have no `addressLists` and full `usage`; every reader handles both, and every check that compares a stored Preview with a recomputed one first passes the stored one through `storedPreview` (see Oracle). Migration 056 keeps Previews with `addressLists` away from replicas before it, which would serve the rows without their lists.

## After

| Wave | `preview` before | `preview` after | Plan (#230 harness) | Artifact before | Artifact after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2,000 NICs, 200 spoke NSGs | 11,195,328 | 3,108,319 | 5,574,019 | 16.77 MB | **8.68 MB** |
| 2,000 NICs, no spokes | 5,114,074 | 2,824,705 | 4,880,393 | 9.99 MB | 7.71 MB |
| 1,000 NICs, 200 spoke NSGs | 6,873,208 | 1,683,639 | about 2.86 MB | 9.74 MB | about 4.55 MB |

At 2,000 × 200, `preview.nsgs` drops from 6,029,875 to 203,075 bytes plus 29,146 bytes of `addressLists`, and `usage` from 2,338,462 to 49,091. With the 4.0 MB plan of the #230 engine benchmark the artifact is 7.1 MB. The plan of the 1,000-interface wave is the harness artifact less its parts outside the plan; the script gives the plan before #230 of that wave to the byte (133,912,744).

`packages/engine/test/preview-address-lists.unit.test.ts` guards the size: 2,000 moving interfaces and 200 changed NSGs keep the artifact without its plan under 4.4 MB, so with the #230 plan of 5.6 MB the Preview stays under 10 MB. That test plans without member steps, since the plan on main still needs 800,000 edges.

## Oracle

The worker and the oracle both call `computeDraftPreview`, so the compact form is part of the computed result, not a step of the persistence.

* `apps/server/test/preview-address-lists.db.test.ts` (PostgreSQL 17) computes a Preview through the worker in which two lists of 40 IPs each repeat in two NSGs. It compares the persisted `change_set_preview.result` with `computeDraftPreview` over the uncached `loadPreview`, as `docs/performance/preview-positive-debffec/verify.mjs` does, and checks that a Zone editor of one NSG sees its list as list 0 and none of the other list's IPs.
* `packages/engine/test/preview-address-lists.unit.test.ts` checks that resolving the lists gives the rows of the translation exactly, that short and single lists stay in their rows, that `usage` keeps the changed NSGs, and that `storedPreview` turns a Preview of the earlier form into the compact one and leaves a compact one unchanged.
* Four checks compare a stored Preview with a recomputed one: Submit and Approve (`applyReview`) and Folder layout edits on a submitted or scheduled set (`reviewFolderEdit`) in `packages/db/src/approval-review.ts`, and the publication of Commit and scheduled Commit (`publish` in `packages/db/src/versions.ts`). The recomputed side comes from `computeDraftPreview`; the stored side goes through `storedPreview`, so a Preview stored before this change still matches. The DB test sets a Preview to the earlier form (every list in its row, `usage` of every NSG of the Version) and submits, approves and commits it, and in a second case keeps its schedule across a Folder layout edit and commits it on schedule.

## Limits

* The 8.68 MB combine the #230 harness plan with this branch's parts outside the plan; no harness wave ran on a build with both changes, since #230 is not on main yet. Measure the wave again after both are merged.
* The margin is about 1.3 MB. Plan and `managedAsgs` grow by about 4.1 KB per moving interface together (2.7 KB and 1.4 KB between the 1,000 and 2,000 waves), so a Change set that moves more than about 2,300 interfaces between Managed ASGs in one VNet with 200 such spoke NSGs exceeds 10 MB again. Storing `managedAsgs` as the members that join and leave would be the next step.
* During a rolling upgrade, replicas before migration 056 still recompute the earlier form. They answer Submit, Approve and Commit of a Preview that a current worker stored with 409, and a scheduled Commit they run fails with `previewChanged` (README, Change set Preview).
