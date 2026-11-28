# Data model

## 1. Versions and Change sets

The database stores Version history as validity ranges and retains each committed Change set's operations. The map owner selected this design on 2026-11-28 after comparing three PostgreSQL layouts. [ADR 0030](../adr/0030-version-history-as-validity-ranges.md)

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

## 2. How to read the storage catalog

The tables below describe the design target for one Instance. A key identifies a logical record within that Instance. Names in backticks label tables or families of tables for implementers. Only the [first migration](../../packages/db/src/migrations/001-instance.ts) and the [schema check](../../packages/db/src/index.ts) describe the implemented schema at this revision. The migration creates the singleton `nsgfw_instance` with its UUID. At startup the app checks the applied migration names in `kysely_migration`.

**Package ownership and writers.** For every table below, `packages/db` owns its PostgreSQL representation, migrations and queries. “API” and “worker” refer to the two runtime roles of `apps/server`. “Commit” means the server's publication transaction from Chapter 1, whether a person or a job initiated it. `packages/model` owns the domain types and validation. `packages/engine` computes translation, Import, Preview and plan results. `packages/contract` generates the Terraform Data contract. Both generators are pure. The server persists their results and obtains observations through `packages/azure` and Git provider results through `packages/git`. [Architecture, repository and process roles](architecture.md#repository)

### Database principals

| Principal | Ownership, access and lifecycle |
|---|---|
| Migrator | Runs the one-shot `migrate` process as schema owner. Creates the Instance ID on first migration, applies additive migrations, updates the migration ledger and grants runtime access. Uses the migrator identity in hosted PostgreSQL or an owner credential mounted only in the migrate container on premises. |
| Runtime | API and worker use the Tool identity's database role in hosted PostgreSQL or a runtime password from Key Vault on premises. The role owns no table. It reads the migration ledger, has DML on domain data, and has only INSERT and SELECT on audit entries. UPDATE, DELETE and TRUNCATE on the audit table are unavailable to runtime. |
| Server administrator | The operator group in hosted PostgreSQL, or the operator on premises, administers the database server separately from application runtime and migrations. |

The runtime refuses startup against a schema missing required migrations. The database principals are separate from the Entra app registration that signs users in and looks up directory objects, and from a person's Role assignments in nsgfw. [ADR 0013](../adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md) and [ADR 0015](../adr/0015-separate-migrate-step-protects-audit-log.md)

## 3. What a Version contains

The Rule base spans all Environments. In the table below, add the first visible Version to each stable key to identify a particular interval. The writer for every interval is Commit. An edit first exists as an operation on a Change set. Only publication changes what a Version reader sees. [ADR 0001](../adr/0001-central-rule-base-across-environments.md) and [ADR 0030](../adr/0030-version-history-as-validity-ranges.md)

| Logical table | Stable key | Value visible at the selected Version |
|---|---|---|
| `version` | Global Version number (header, one row per Commit) | Producing engine version, source Change set and committed revision, Commit actor, time and reason where applicable. Exists even if delivery fails or a layout-only Commit starts no Deployment. |
| `rule` | Rule ID | Name, enabled state, action, source, destination and service references, comment, expiry and Rule owner (Entra object ID of a user or group). A Rule number is calculated from its position. |
| `object` | Object ID | Name, kind and definition of Address and Service objects and groups, including group member references and service protocol/ports. A single IP or CIDR Address object may restrict its Coverage to named VNets. An ASG object or External ASG object carries its automatic-adoption flag. An External ASG object identifies the one Unmanaged ASG it reads. |
| `zone` | Zone ID | Unique Zone name, subnet resource ID, Environment, Managed NSG, Egress posture, Extra prefixes and three Inherited defaults (inbound from VirtualNetwork, outbound to VirtualNetwork, outbound to Internet). Re-homing keeps the Zone ID. |
| `folder`, `placement` | Folder ID for a Folder, entity kind and ID for a position | Case-insensitively unique Folder name. The global order holds both Folder positions (including empty Folders) and Rule positions. A Rule belongs to zero or one Folder, kept with its placement. Folder IDs never change or get reused. |
| `internal_address_space` | Instance | Prefixes used by all destination-enforced Zones. A Change set edits them, and its Commit versions them with the Rule base. |
| `recorded_inventory` | Environment and resource or fact identity | Subscription membership, VNets, address spaces and peerings, subnet prefixes and `privateEndpointNetworkPolicies`, interfaces, private endpoints, their IPs and External ASG membership. Reads at an old Version keep the translation inputs of that Version. |
| `asg_member`, `managed_asg` | Object ID and member resource ID, or Object ID and VNet ID | Members and their recorded addresses, and the identity of the Managed ASG in each VNet holding managed interface members. A member is a whole network interface or private endpoint. Managed ASG writes concern IPv4 interface configurations. Private endpoints and IPv6 use IP fallback. |
| `nsg_target`, `generated_nsg_rule` | NSG resource ID, then direction and generated rule identity | Managed or Retired NSG content, subnet association target, generated names, priorities and rule content. For a Rule's output, retain the originating Rule ID and split identity. The name follows `nsgfw-r<Rule ID>-<in\|out>-<hash>`; the eight-hex-character hash identifies the split. Priorities are local to an NSG and direction. Record a posture element as the origin of a fixed rule such as a Platform exception or Deny-all. |
| `import_provenance` | Imported Rule ID and source NSG/rule identity | Source NSG, legacy NSG rule replaced, original name, priority and direction. A merged Rule retains every contributing source. The source content remains identifiable in its onboarding Import snapshot. |

Coverage governs placement and access. Zone posture, VNet binding, ASG membership and Internal address space can therefore change generated content without changing the text of a Rule. Removing a Zone with a surviving subnet leaves an associated Retired NSG with Platform exceptions and Deny-all, subject to the Application Gateway v2 outbound exception in the [translation design](translation-engine.md#step-6-the-posture-of-every-managed-nsg). A missing subnet or departed subscription raises an operational flag pending a person's decision. [ADR 0004](../adr/0004-place-rules-by-coverage.md), [ADR 0005](../adr/0005-stable-nsg-rule-identity.md), [ADR 0006](../adr/0006-asg-objects-one-managed-asg-per-vnet.md), [ADR 0016](../adr/0016-destination-enforced-egress-and-deny-rules-on-both-sides.md), [ADR 0017](../adr/0017-extra-prefixes-and-vnet-bindings.md) and [ADR 0029](../adr/0029-a-removed-zone-leaves-a-retired-nsg.md)

### Version export

The UI and API export one documented, versioned JSON document for one selected Version to a principal with a Role in the instance Scope. Read the Version header and the intervals visible at that number. The document carries Rules with stable references, Folders with names, positions and Rule membership, Objects, Zones, Instance settings including the Internal address space, and generated NSG rules with their names and priorities per NSG and direction. The export format version identifies the serialization separately from the global Version number and the engine version. Generate the download from these rows. The MVP has no JSON import. [Exit](architecture.md#exit) and [Version history](https://github.com/mfgAkilae/nsgfw/issues/36)

The accepted design fixes those contents. The [prototype serializer](https://github.com/mfgAkilae/nsgfw/blob/e88053ad9c3f6fac21f92db6b3a5782cf07655f8/prototypes/version-storage/measure.py) measured an envelope with `format`, `version`, `engine` and `entities`. Its field spelling, tuple encoding and selection of settings beyond versioned Rule base settings need a public contract decision before clients can depend on them.

## 4. Work before and after Commit

| Logical table | Key | Writer and lifecycle |
|---|---|---|
| `change_set` | Change set ID | API creates and updates the owner, description, optional ticket reference, state and current revision. Worker records the cause of a tool-prepared Change set. Dismissal records Discarded, who dismissed it, why and the cause, so the worker suppresses regeneration for that same cause. |
| `change_set_editor`, `change_set_event` | Change set and principal, or Change set and event | API maintains co-editors and records each hand-over (previous owner, new owner, actor, time). Former owner becomes co-editor. Preserve changes to description and ticket with actor and time for audit and comparison since Approval. These edits keep the state and Approvals. |
| `revision`, `operation`, `pin` | Change set and revision, plus operation sequence or Environment and resource for a pin | API or worker stores base Version, ordered edits with author, target and arguments, and pinned Azure facts. Operations cover Rule, Object, Zone, Internal address space and Folder edits. Folder verbs are create, rename, remove and move. Placements carry neighbours and Folder. Keep the committed sequence for Revert. |
| `preview`, `approval` | Change set, revision and Affected Zone (or instance Scope where required), plus artifact or decision identity | Server caches calculated Preview by revision. API records approver, decision, time, covered Zones and exact immutable Preview seen (including pre-check evidence). Keep evidence across Rebase and later checks or decisions. Recheck the person's current Role and required level at Commit. |
| `commit_request` | Change set | API stores who scheduled the Commit and when it should run, or the queue condition behind an open Re-translation. Worker rechecks Rebase, authority, validation and pre-checks on execution. Stage 1 failure leaves no Version. The Change set loses its schedule and remains Approved, or returns to Submitted if it lacks Approval. Recovery entry also clears schedules and queued requests. |
| `retranslation`, `approval_owed` | Tool-prepared Change set, then carried Commit and Affected Zone | Worker records the new engine version, changed output and affected Environments. Its Change set has no Rule base edits. Track which portions an Emergency Commit, expiry of an allow Rule or automatic Adopt carried, and each Approval still owed afterwards. API records later decisions and links them to the delivered change. |
| `current_change_set`, `user_view` | Person's Entra object ID | API remembers the person's edit destination among their open Change sets and their closed Folder IDs, light/dark preference, language and row density. Switching Change sets preserves drafts. Personal preferences are outside every Version, Rebase, Approval and Restore. |

See [Change set management](console.md#change-set-management), [ADR 0007](../adr/0007-isolated-change-sets-with-optimistic-rebase.md), [ADR 0008](../adr/0008-approval-by-affected-zones.md), [ADR 0021](../adr/0021-folders-are-layout-outside-approval-and-rule-conflicts.md) and [ADR 0028](../adr/0028-an-engine-upgrade-is-a-re-translation-that-approvers-cannot-reject.md).

### Onboarding evidence

| Logical table | Key | Writer and lifecycle |
|---|---|---|
| `import_snapshot` | Onboarding Change set, snapshot and NSG resource ID | Server captures the existing NSG, legacy rules and priorities for Import and links the reviewed revision to the snapshot. If the source changes, the server re-imports unedited Rules and resets Approvals. With edited Rules, Commit waits for an Author with the Zone editor Role to choose Re-import or Keep snapshot. |
| `onboarding_zone`, `handover` | Onboarding Change set and Zone, with the evidence confirmed | API stores Import or start empty, Preserve behaviour per Zone, adopt in place or swap, and the Author's Handover confirmation with time and the foreign-IaC evidence it covered. Approvers see that confirmation before Commit. Preserve behaviour informs Inherited defaults. |
| `import_note` | Onboarding Change set and note, linked to relevant Zone and imported Rules | Server stores the mapping or placement issue, level (blocking, warning or info) and resolution. A Zone admin acknowledges warning or info notes through the API, with who and when recorded in audit outside a Change set. A blocking note needs resolution. |

The constraint merge preserves provenance and records an Author's pinned placements. Import can interleave Rules with existing Rules and creates no Folders. [ADR 0003](../adr/0003-adopt-existing-nsgs-in-place.md), [ADR 0011](../adr/0011-import-preserves-behaviour.md) and [Import review](https://github.com/mfgAkilae/nsgfw/issues/37)

## 5. Delivery and observation

A Version says what a Commit published. Deployed state answers what reached each resource. Observed inventory says what the tool last read in an Environment. For example, after a partial Deployment, one NSG may already carry the new Version tag while another still has its previous content. A pending write is only Drift if the resource differs from its own Deployed state. [ADR 0020](../adr/0020-versions-record-the-azure-inventory.md), [ADR 0022](../adr/0022-a-version-exists-from-its-commit-and-deployments-plan-from-the-deployed-state.md) and [ADR 0026](../adr/0026-drift-is-resolved-by-adopt-or-overwrite.md)

| Logical table | Key | Writer and lifecycle |
|---|---|---|
| `observed_inventory` | Environment and resource or fact identity | Onboarding, Drift poll and full reconcile refresh the facts listed under recorded inventory, including current peering and subnet associations. Observations advance independently of Versions. |
| `deployed_state` | Environment, resource ID and owned part where applicable | Worker seeds content at in-place adoption and records what Azure stored after writes. Covers NSGs and their rules, Managed ASGs, interface membership and subnet associations. Store the actual `nsgfw-version` and `nsgfw-managed-by` on tagged resources. Content changes advance the Version tag. Overwrite restores the stored content and tag. Terraform advances this record when Azure shows the merged target. |
| `drift` | Environment, resource and difference | Worker records detection time, confirmed observation against Deployed state, actor evidence if available, severity and resolution (including Adopt Change set or Overwrite Deployment). Track missing subnets and departed subscriptions as flags. |
| `deployment`, `environment_lease` | Deployment ID, or Environment for its exclusive write lease | Server creates a Deployment per affected Environment. Worker records target Version, cause (including Overwrite or catch-up), result, supersession, lease holder and heartbeat. Retry resumes from recorded progress. A newer Deployment waits for writes in flight, then plans from Deployed state. |
| `deployment_write` | Deployment and write ID | Worker persists target resource, operation and owned content, member step if applicable, status, attempts, times, observed result and error. History includes successful writes. A network interface has at most two planned writes per Deployment, one per member step. Retries are attempts on that write. |
| `write_edge` | Deployment plan, waiting write and prerequisite | Server persists the engine's dependency edges, Crossing-flow edges and member-step boundaries. Record the flow or affected membership, prerequisite resource, observed completion and applicable Settle time. A cross-Environment edge identifies the other Environment and **NSG** so any Deployment that delivers the prerequisite can satisfy it. |
| `terraform_step` | Deployment and ordered step, with pull request attempt | Worker records repository, branch, pull request, expected head commit, merge or close state, revision value, auto-merge request, target, observation progress/result and apply timeout or error. It watches a merged step even after supersession. A merge alone cannot advance Deployed state. |
| `last_data_contract` | Terraform Environment and root module | Worker retains the last Data contract written, file path, revision, data contract version, time written and last observed apply. Each step writes the complete root target, leaving later steps' resources at Deployed content. Includes rules, tags, associations, ASGs, memberships and import entries. |
| `contract_hand_edit` | Terraform Environment, root module and file | Drift poll compares base-branch files with the last written contract. Record the hand edit, commit, author and time. The Commit dialog confirms replacement. Adopt reads the resource in Azure. |
| Job queue | Job identity | API and worker enqueue durable jobs in PostgreSQL through pg-boss. A replacement worker reads Deployment and write rows for progress and recent write history for its budget. |

The accepted successors to ADRs 0009 and 0018 order individual writes. Dependency edges wait for success. Crossing-flow edges and member-step boundaries also wait for the Settle time. Each Commit replans cross-Environment edges of unfinished Deployments and preserves their Versions and writes. If a Deployment waits only for another Environment it records “waiting for”, releases its lease and resumes automatically with the full Settle time. A failed or skipped prerequisite remains visible and keeps its dependent waiting. The plan stores no set of held Zones. [ADR 0023](../adr/0023-writes-are-ordered-only-by-crossing-flows-with-a-settle-time.md), [ADR 0024](../adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md), [ADR 0025](../adr/0025-the-write-order-spans-environments.md) and [Terraform delivery, ADR 0010](../adr/0010-terraform-mode-data-contract-and-azure-observation.md)

## 6. Access, settings and operational evidence

| Logical table | Key | Writer and lifecycle |
|---|---|---|
| `instance_settings` | Instance | API stores access contact shown to principals without a Role, alert channel, management ports (default TCP 22, 3389, 5985, 5986), threshold for very many Managed NSGs (100), Settle time (10 s) and Settle time for private endpoint Zones (30 s). Internal address space follows the Version intervals in Chapter 3. |
| `webhook`, `inbox` | Configured webhook, or recipient and notification | API stores webhook format (Teams Workflows Adaptive Card or generic JSON) and Key Vault secret **name**. The URL lives in Key Vault. Server routes alerts to the configured channel (email or webhook) and records notifications for the appropriate inbox recipients. |
| `tool_path`, `tool_path_confirmation` | Instance and dependency, or Change set decision and closed path | API records admin-added address, protocol and port alongside read-only paths supplied by deployment configuration. At Submit and Commit, including Emergency Commit, record the person's confirmation, reason and paths in audit. A tool-initiated change that would close a path stays held for a person. |
| `environment` | Environment ID | API stores name, management group or subscriptions, Deployment mode, naming and resource group patterns, Drift poll interval, automatic Overwrite for lost associations and marker tags, `flushConnection` (default off), flow-data workspace and hits window (default 30 days). Terraform settings include repository, base branch, root module path mapping, apply timeout and “merge pull requests automatically” (default off). |
| `role_assignment`, `approval_level` | Principal object ID, Role and Scope, or Scope for a level | API records principal type (user, group, service principal or managed identity), Role, Scope, who assigned it and when. Access follows Coverage. Store the instance default and Environment level with subscription, VNet or Zone overrides. Zone removal drops its local assignments and level. Entra maintains the external app role `InstanceAdmin`. |
| `session` | Opaque session ID | Sign-in API keeps the server-side session in PostgreSQL, including principal, group resolution, authentication and activity times. Cookie identifies the session. Absolute expiry is eight hours, idle expiry 60 minutes. Recovery ends sessions. The server keeps no user access tokens. |
| `permission_check` | Environment or Zone and checked role/resource | Server stores missing actions and last check time, including workspace permission for flow data. Refresh on onboarding, daily and before a Deployment's first write. The tool reports missing grants to the operator. |
| `precheck_run`, `policy_finding` | Change set and run ID, then finding within the run | Server records time, trigger (Submit, on demand, Emergency Commit dialog or Deployment), revision/Version and Deployment, stage or Retry when applicable. Preserve each result with the reviewed Preview. Record resource, assignment, effect, enforcement/exemption and mapped Rule ID where the write represents a Rule. |
| `precheck_waiver` | Change set, assignment and resource for the waived finding | API records the granting admin, reason and finding. A waiver survives Rebase while that finding is the same, appears in Preview and audit, and permits attempting that write. Azure can still deny it. |
| `avnm_snapshot`, `nic_nsg_snapshot` | VNet and observation for effective admin rules, or Zone and observation for NIC-level NSGs | Worker refreshes Security layers at poll/reconcile, and server refreshes at Submit or on request. Include effective action, priority and match, and interface-to-NSG associations and rules so a warning can identify the affected interfaces. |
| `rule_warning` | Evaluated Version or Change set revision, Rule (or Object), warning kind and affected Zone/layer where applicable | Server persists computed code, severity and evidence. Recompute after relevant edits or refreshed observations. Security layers distinguish allow blocked by AVNM Deny or NIC NSG (medium) and deny bypassed by AVNM AlwaysAllow (high). The MVP also reports writes nothing, allows everything, opens a management port from the Internet, lands on very many Managed NSGs, and unused Object. Keep the Zone-specific enforcement warnings for Application Gateway v2 and for private endpoints that NSGs do not filter. |
| `rule_hits`, Flow view cache | Environment, Rule ID and hits window, or authorized query parameters and Environment | Worker refreshes aggregate hits hourly. Store count, actual coverage window and timestamp of newest flow data. Keep the previous sample and its time on timeout. Missing access or data is unknown. On-demand Flow view results have a ten-minute cache. |

The [Rule warnings](translation-engine.md#rule-warnings), [Policy and security-layer decisions](https://github.com/mfgAkilae/nsgfw/issues/21) and [Flow view and hits](architecture.md#flow-view-and-hits) describe the calculations. [ADR 0012](../adr/0012-access-follows-coverage.md), [ADR 0014](../adr/0014-operator-grants-azure-roles-tool-verifies.md) and [ADR 0027](../adr/0027-a-deny-policy-finding-blocks-unless-an-admin-grants-a-pre-check-waiver.md) govern who may read, grant or waive.

### Audit

| Logical table | Key | Writer and lifecycle |
|---|---|---|
| `audit_entry` | Entry identity in chain order | API and worker append actor, action, time, subject, reason/evidence where required, entry Scopes, previous entry hash and own hash. Folder edits carry the Scopes of Rules whose Folder changes. An empty Folder edit carries the instance Scope. Retain entries in the MVP, emit one JSON line per entry and support cursor-based export. |
| Denied-action hourly counts | Principal object ID and hour | API folds denied actions by a principal without a Role into one audit entry per principal and hour with its count. Accumulate the count outside the append-only chain before appending it. |

Readers filter entries by the recorded Scopes. Chain verification runs daily and on admin request. A recovery entry identifies the only accepted fork. The external audit export preserves evidence beyond a database restore point. [Audit log and export](architecture.md#audit-log-and-export) and [ADR 0019](../adr/0019-instance-identity-in-the-database-and-recovery-mode.md)

## 7. Instance identity and Recovery mode

| Logical table | Key | Writer and lifecycle |
|---|---|---|
| `nsgfw_instance`, recorded identities | Singleton | First migration creates the Instance ID. At first start the server records the Tool identity's object ID and the app registration's client ID. Restores carry these values with the database. |
| `recovery` | Recovery event ID | Startup/daily check or admin action records trigger and time, database Version, highest Version found in Azure, restore marker (source and time) when supplied, and manual reason when applicable. API records who ended the mode, when and the mandatory reason. |
| ID sequences | Instance and ID kind | Server advances allocation on entering Recovery mode as described below. Historical records retain their original IDs. |
| Recovery entry in `audit_entry` | Audit entry identity linked to recovery event | Server chains the entry to the restored last entry, recording its hash, the event and the highest Version found in Azure. The database continues from that entry even if the long-term export also has the lost tail. |
| `recovery_difference` | Recovery event, Environment and differing resource or part | Server records known-but-changed, missing or unknown managed resource, database and observed evidence, and disposition with actor/time. Record Overwrite (or Re-create), Adopt and its Change set, new onboarding and its Change set, Terraform Confirm, or left as Drift. |
| `recovery_identity_choice`, `copy_handover` | Recovery event, then Environment after a Copy | API records the admin's Move or Copy choice and confirmation about the old installation. Move keeps the Instance ID. Copy assigns a new ID. Record each Environment's audited Handover by a holder of `InstanceAdmin`, including who and when. The gate survives the end of Recovery mode until confirmed. |

**ID jump.** Rule ID, Zone ID, Object ID and global Version number allocation advance past the highest values found in Azure with a reserve of 10,000 for lost allocations visible only in the audit export. Folder ID allocation also jumps by the reserve from its restored sequence because Folder IDs never reach Azure. These jumps affect future allocations. Rule numbers still follow positions, and neither resource IDs nor references in surviving Versions get renumbered. The Instance UUID changes only on Copy. [ADR 0019](../adr/0019-instance-identity-in-the-database-and-recovery-mode.md) and [ADR 0021](../adr/0021-folders-are-layout-outside-approval-and-rule-conflicts.md)

The worker checks before starting jobs. A higher resource Version tag, restore marker, changed runtime identity or manual start enters Recovery mode. Scheduled and queued Commits clear with notice. A running Deployment stops after writes in flight. Drift polling continues. ARM Overwrite can resolve a single difference, while Adopt and onboarding Change sets wait until the mode ends. Terraform withdraws auto-merge and withholds pull requests until all differences in the root module are adopted or confirmed. Confirmed differences remain Drift. After Copy, Deployments and automatic Overwrite also wait for that Environment's Handover. Ending the mode can leave ordinary Drift and pending Handovers. [Recovery mode and Change set management](https://github.com/mfgAkilae/nsgfw/issues/43)
