# MVP increment plan

The [MVP spec](https://github.com/mfgAkilae/nsgfw/issues/48) has 81 build increments. Start with the shared model and the pure Translation engine. In parallel, the first server and console enable sign-in, private edits and Environment onboarding. A person can exercise these paths against a local Instance before obtaining access to Azure.

## Delivery order

| Stage | What becomes usable | Evidence before shipping |
| --- | --- | --- |
| Local foundation and Translation engine (#49–58) | A developer can start the image and turn a Rule base and inventory into Managed NSGs, a Preview, a write order and Import proposals. | Reproduce the engine design's worked examples, compare incremental and full translation, run the image against PostgreSQL and verify the browser uses the same model. |
| Edit, review and publish (#59–65, #80–87) | An editor can build a private Change set, inspect the Preview and commit a Version. Operators gain the Versions page, Audit log, Restore, Revert and scoped access. Collaborators can rebase and manage Change sets. | Exercise concurrent users and Commit boundaries through the REST API and PostgreSQL. Drive the principal console paths through Playwright. Exercise step-up on the test tenant at the live gate. |
| Manage one ARM Environment (#66–79, #88–93, #113) | An admin can onboard an Environment, Import existing policy and deploy a Commit. Deployments and the Deployment view expose writes and failures. The Drift tab exposes observed differences. Import includes its snapshot and Handover where another writer manages the resource. | Use recorded inputs for Reader and Writer checks, Import, Policy, ordered writes, Retry and Drift. Drive the console against the same API. The nightly checks below exercise Azure's own permission and data-plane behavior. |
| Operate and release the small profile (#94–104, with #128 for sizing) | An operator can install the ARM profile with one Environment, Approval level none as a setup choice, an IP filter for public ingress, marker tags, health, export, a recovery runbook and the Recovery screen. Private networking remains the installation default. | Verify the installed digest, migrate first, check real permissions and both ingress variants, and exercise Recovery. Use the synthetic load test to size the API and worker. Only the nightly cases for features in this release gate the small profile. |
| Approvals, multiple Environments and Terraform (#105–112, #114) | Operators can require Approval per Affected Zone, schedule or expedite Commits, order writes across Environments and deploy through GitHub or Azure DevOps. Pull request cards, Data contract files and Terraform Overwrite arrive with Terraform mode. | Exercise authorization and approval invalidation through the API, compare deterministic contract bytes and observe Azure after apply on the supported matrix. |
| Expanded policy, inventory and operations (#115–129) | Operators gain the Coverage read filter, Pre-check waivers, Security layers and their Rule warnings, IPv6, External and tool-managed ASGs, Folders, Re-translation and on-premises hosting. The load and Change set management increments can run as soon as their own prerequisites allow. | Extend engine fixtures, PostgreSQL/API cases and browser flows for each increment. Add the corresponding regional, ASG, IPv6 and hosting checks to the nightly suite as the features become usable. |

The ranges describe release content. The **Prerequisites** column below records the native issue dependencies and determines when work can start. For example, #113 follows #74 even in ARM mode, and #128 can run after #63 and #73. Folder behavior in Review, Rebase, Restore, Revert and Import ships with #124–125. The three Flow view helpers ship with #93, and Security-layer warning severity with #118.

### Provider coverage

The map owner confirmed the 81 increments and the release grouping above on 2026-11-28. The nightly provider matrix covers azurerm 4.x and 5.x. azurerm 3.x has no support commitment. Use azapi 2.x and exercise the modules and default HCL with Terraform 1.7 or later and OpenTofu. Record the exact CLI and provider versions with the run. #100 owns the installation, #101 the access module and #109 the Data contract. [Architecture](architecture.md#deployment)

## Verification and the first test subscription

The four [test seams](architecture.md#tests-and-ci) are the pure engine and model (1), the server's REST API with real PostgreSQL and simulated external services (2), Azure integration (3), and Playwright against the server (4). Pull requests run the applicable local seams. A passing local test establishes app behavior for its inputs. Azure permission enforcement, Microsoft Entra behavior, propagation lag and Terraform applies have separate acceptance evidence.

1. Finish the locally verifiable work first. In particular, #66 covers onboarding through seams 2 and 4. It can close once those criteria and delivery pass.
2. First use of the dedicated test subscription is the #103 access gate when a live-only acceptance check becomes unavoidable. A person provisions the new OIDC principal. The protected nightly or manual job verifies its access by creating and deleting a disposable NSG. Fork pull requests have no access.
3. The first **onboarding** integration check is linked access. Exercise the documented actions at the relevant scopes across the subnet, NSG and, when applicable, network interface, using both sufficient and deliberately incomplete role assignments. Keep #101's shared permission list and #66's diagnostics in agreement. This check follows access setup and precedes relying on the onboarding permission result for a real Deployment.
4. #104 depends on #69 and #103. It owns the repeatable live suite and the lag threshold. #100 and #101 require their own live installation or role-assignment evidence, and #109 requires a live apply. Record those results when their features are ready. Keep the later-stage cases visible under #104 until verified. The [research table](../research/empirical-checks.md#deferred-checks-nightly-integration-tests) records the working default for each.

For #69 and #99, keep `flushConnection` off. Reopen the default decision only after U14 shows that a connection still allowed by policy survives the NSG write. Measure re-evaluation time in the same test. A successful measurement prompts a decision by the map owner. [Decision #27, point 16](https://github.com/mfgAkilae/nsgfw/issues/27#issuecomment-6754633144)

## Build details assigned by the design review

| Increment | Decision to make and verify there |
| --- | --- |
| #87 | Choose the rate limit for principals without a Role. Test the boundary through the public API. |
| #109 | Specify how default HCL reads existing tags and how azapi merges them. Apply with third-party tags present and check they survive. Fix the Data contract field names and encoding with deterministic byte fixtures. |
| #94 | Define the scope of the startup Recovery check and how the Instance records a handled restore marker. Restart twice against the same restored database. |
| #95, #111–112 | Define and persist what confirms a difference for a Terraform root module in Recovery mode. Exercise the PR gate before and after confirmation. |
| #67, #72 | Account for ARM reads outside Deployments, including inventory. Test their effect on the read budget while a Deployment is active. |
| #52 | Specify how `*`, a service tag and one prefix count towards the 250,000 product limit. Fix the hash algorithm and key encoding for stable NSG rule names and include fixtures at the limit. |
| #53, #67 | Define the source and refresh of regional private endpoint support data. Translate fixtures with known and unknown support. |
| #100, #109 | Record the exact OpenTofu versions used for the modules and default HCL, and publish the run matrix with the results. |
| #110, #114 | Exercise the GitHub merge check and determine which Azure DevOps state proves that a pull request merged. Azure observation determines whether the step reached its target. |

Two details from the accepted designs travel with their implementation tickets. In #73 a dependent write after a private endpoint Zone's NSG or subnet-association write uses the separate Settle time (default 30 s). In #74 a stale Import snapshot blocks Commit until the Author chooses Re-import or Keep snapshot. #113 records Handover before Submit when Approval is in use and before Commit with Approval level none. [Translation engine](translation-engine.md) · [Console](console.md) · [Design review outcome](../review/design-package-review.md#outcome)

## Backlog increments

### Workspace and Translation engine

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#49](https://github.com/mfgAkilae/nsgfw/issues/49) | Build the workspace and run one image as API, worker, both, or migrator. | Build and lint the strict ESM workspace, enforce licences, run unit and PostgreSQL tests and a Playwright smoke, then exercise image roles, probes and stale-schema refusal. | None |
| [#50](https://github.com/mfgAkilae/nsgfw/issues/50) | Share validated Rules, Zones, Address and Service objects between server and browser. | Exercise every validation code, including parameters, built-ins and non-empty selections (Unit tests). | #49 |
| [#51](https://github.com/mfgAkilae/nsgfw/issues/51) | Translate a Zone-to-Zone allow into the source outbound and destination inbound rules within the fixed NSG frame. | Check placement, defaults, disabled Rules and the absence of return-traffic rules (Engine fixtures). | #50 |
| [#52](https://github.com/mfgAkilae/nsgfw/issues/52) | Preserve generated names and priorities across Versions while allocating new rules within Azure limits. | Insert into gaps, exhaust a window and breach a versioned limit (Engine fixtures). | #51 |
| [#53](https://github.com/mfgAkilae/nsgfw/issues/53) | Enforce strict or destination-enforced egress and each Zone's Inherited defaults. | Compare both sides of deny Rules and the Application Gateway v2 exception (Engine fixtures). | #51 |
| [#54](https://github.com/mfgAkilae/nsgfw/issues/54) | Derive Coverage from the supplied inventory and expand groups, prefixes and service tags. | Exercise VNet bindings, Extra prefixes, empty Coverage and service-tag partitioning (Engine fixtures). | #51 |
| [#55](https://github.com/mfgAkilae/nsgfw/issues/55) | Preview changed NSGs, associations and Affected Zones by retranslating only changed inputs. | Compare incremental and full results on generated estates, including names and priorities (Engine fixtures). | #52 |
| [#56](https://github.com/mfgAkilae/nsgfw/issues/56) | Order NSG writes so an intermediate state cannot open a Crossing flow. | Check close-before-open edges and Settle time, and reject a cycle with its causative flows (Engine fixtures). | #55, #53 |
| [#57](https://github.com/mfgAkilae/nsgfw/issues/57) | Identify the deciding Rule or default on each side and report the five Rule warnings. | Check all five warning codes, their severity and non-blocking behaviour (Engine fixtures). | #53, #52, #54 |
| [#58](https://github.com/mfgAkilae/nsgfw/issues/58) | Import an existing NSG into ordered Rules with provenance and Import notes. | Translate back and compare decisions with the original NSG, including overlap and cycles (Engine fixtures). | #54, #52, #53 |

### Editing, Preview and Version history

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#59](https://github.com/mfgAkilae/nsgfw/issues/59) | Sign in through Entra to the bilingual console with per-user light and dark modes. | Check the server-side Session, InstanceAdmin access, no-Role contact and saved preferences (REST and Playwright). | #49 |
| [#60](https://github.com/mfgAkilae/nsgfw/issues/60) | Edit Rules in a side panel against a private Current Change set. | Check field validation in both languages, authorship, isolation before Commit and discard (REST and Playwright). | #50, #59 |
| [#61](https://github.com/mfgAkilae/nsgfw/issues/61) | Manage Address and Service objects and groups, and select Objects, Zones or service tags in the editor. | Check picker contents and the references shown when deleting an Object in use (REST and Playwright). | #60 |
| [#62](https://github.com/mfgAkilae/nsgfw/issues/62) | Reorder, edit, search, filter, clone and bulk-update Rules in the table. | Check neighbour IDs, stable Rule numbers under filters and responsiveness at 10,000 Rules (REST and Playwright). | #60 |
| [#63](https://github.com/mfgAkilae/nsgfw/issues/63) | Review the latest Change set revision in the Preview and commit bar. | Check debounce, revision caching, generated differences and a limit breach blocking Commit (REST and Playwright). | #55, #60 |
| [#64](https://github.com/mfgAkilae/nsgfw/issues/64) | Commit the next global Version and compare it with earlier Versions. | Check serialized Commits, required description and reproducible Rule base, inventory and generated state (REST and Playwright). | #44, #63 |
| [#65](https://github.com/mfgAkilae/nsgfw/issues/65) | Inspect an append-only Audit log recording each mutation with its reason, result and Scopes. | Check chained hashes, runtime table privileges, JSON-lines output and view filters (REST and Playwright). | #64 |

### Onboarding, ARM Deployment and Drift

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#66](https://github.com/mfgAkilae/nsgfw/issues/66) | Onboard a disjoint ARM Environment and identify the Tool identity permissions it lacks. | Exercise initial and daily permission checks and rejection of overlapping subscriptions (REST and Playwright). | #59 |
| [#67](https://github.com/mfgAkilae/nsgfw/issues/67) | Inspect observed network inventory and the onboarding eligibility of each subnet. | Check initial and daily reads, exclusion reasons and handling of throttled inventory requests (REST and Playwright). | #66 |
| [#68](https://github.com/mfgAkilae/nsgfw/issues/68) | Onboard a subnet without an NSG as a named Zone through a Change set. | Preview the generated NSG, association and proposed DNS Rule, including pins for new facts (REST and Playwright). | #67, #64 |
| [#69](https://github.com/mfgAkilae/nsgfw/issues/69) | Deploy the committed target through ARM and record observed writes per Environment. | Check GET before write, whole-NSG PUT, tags, association order and observed success (REST with PostgreSQL and fake providers). | #56, #68 |
| [#70](https://github.com/mfgAkilae/nsgfw/issues/70) | Follow a Version into a Deployment and inspect each planned write and result. | Inspect Environment status, pending Versions and the error on a failed write (REST and Playwright). | #69 |
| [#71](https://github.com/mfgAkilae/nsgfw/issues/71) | Retry failed writes, recover a worker's expired lease and supersede an unfinished Deployment. | Exercise the three read-back outcomes after a crash and continued independent writes (REST with PostgreSQL and fake providers). | #69 |
| [#72](https://github.com/mfgAkilae/nsgfw/issues/72) | Stop a Commit or Deployment at its pre-check stage and stay within the Azure write budget. | Separate stage-one and stage-two failures, restore the budget after takeover and honour Retry-After (REST with PostgreSQL and fake providers). | #69 |
| [#73](https://github.com/mfgAkilae/nsgfw/issues/73) | Enforce write-order edges and wait for data-plane convergence where required. | Verify the default ten-second wait after success, immediate plain dependencies and a blocked successor after failure (REST with PostgreSQL and fake providers). | #69 |
| [#74](https://github.com/mfgAkilae/nsgfw/issues/74) | Adopt an existing NSG in place or swap a shared NSG while onboarding. | Verify stored Import evidence, note acknowledgement and preserved traffic decisions in Preview (REST and Playwright). | #69, #58 |
| [#75](https://github.com/mfgAkilae/nsgfw/issues/75) | Remove a Zone while its subnet stays protected by a Retired NSG. | Check references before Commit and that the retired posture retains the applicable platform exceptions and denies, including the Application Gateway v2 exception (REST and Playwright). | #69 |
| [#76](https://github.com/mfgAkilae/nsgfw/issues/76) | Detect and display Drift between Azure and the Deployed state. | Confirm poll hits with GET, reconcile daily, and distinguish pending writes and independently owned tags (REST and Playwright). | #71 |
| [#77](https://github.com/mfgAkilae/nsgfw/issues/77) | Resolve Drift by adopting observed state into a Change set or overwriting it with deployed state. | Check the two paths, preserved external tags, optional automatic association repair and audit entries (REST and Playwright). | #76 |
| [#78](https://github.com/mfgAkilae/nsgfw/issues/78) | Turn inventory changes that affect translation into reviewable Adopt Change sets. | Check adopted neutral facts, affected NSGs, and flags for a deleted subnet or departing subscription (REST with PostgreSQL and fake providers). | #77 |
| [#79](https://github.com/mfgAkilae/nsgfw/issues/79) | See waiting Change sets through an inbox and bell, including changes prepared by the tool. | Follow the bell, verify its count and take over a tool Change set (REST and Playwright). | #78 |

### Concurrent editing, version operations and access

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#80](https://github.com/mfgAkilae/nsgfw/issues/80) | Restore an earlier Rule base or revert one Commit by preparing a new Change set. | Preview both paths, retain adopted Azure facts and require a separate choice for Zone lifecycle changes (REST and Playwright). | #64 |
| [#81](https://github.com/mfgAkilae/nsgfw/issues/81) | Notify owners before expiry and expire temporary access appropriately. | Check the 14-day notice, automatic allow disablement, deny review and Tool path protection (REST with PostgreSQL and fake providers). | #64 |
| [#82](https://github.com/mfgAkilae/nsgfw/issues/82) | Rebase open Change sets and resolve concurrent Rule, Object, Zone and placement conflicts. | Exercise overlapping opposite-action order conflicts and edits to distinct fields of the same entity (REST and Playwright). | #64 |
| [#83](https://github.com/mfgAkilae/nsgfw/issues/83) | Switch among Change sets and share editing or Commit with named co-editors. | Create and switch the current set from the bar or list, then exercise co-editor rights (REST and Playwright). | #82 |
| [#84](https://github.com/mfgAkilae/nsgfw/issues/84) | Assign Roles to Entra users and groups through a Scope tree and enforce them on the server. | Check inheritance, group refresh, read-only access and missing editor rights in an Affected Zone (REST and Playwright). | #64, #67 |
| [#85](https://github.com/mfgAkilae/nsgfw/issues/85) | Require fresh Entra authentication for changes to Role assignments. | Check the 15-minute `auth_time` threshold and complete the original action after step-up (REST and Playwright). | #84 |
| [#86](https://github.com/mfgAkilae/nsgfw/issues/86) | Export Audit entries to a SIEM and verify the full hash chain. | Page through the cursor API and surface a broken chain in both daily and on-demand verification (REST with PostgreSQL and fake providers). | #65 |
| [#87](https://github.com/mfgAkilae/nsgfw/issues/87) | Let scripts and CI use the documented REST API with the principal's Entra Roles. | Check OpenAPI, bearer-token Role resolution and rate limiting for principals without a Role (REST with PostgreSQL and fake providers). | #84 |

### Zone inspection, Recovery and operations

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#88](https://github.com/mfgAkilae/nsgfw/issues/88) | Inspect the full effective NSG evaluation order for one Zone. | Verify defaults and platform bands, plus each originating Rule and its generated priorities (REST and Playwright). | #69, #53 |
| [#89](https://github.com/mfgAkilae/nsgfw/issues/89) | Change Zone egress, Extra prefixes, Inherited defaults and instance-wide Internal address space. | Preview the affected Zones and an overlapping-prefix warning (REST and Playwright). | #88 |
| [#90](https://github.com/mfgAkilae/nsgfw/issues/90) | Show the policy assignment, effect and reason before committing or deploying a write. | Check both pre-check stages, enforced deny findings and modification of a tool-owned field on write (REST and Playwright). | #69 |
| [#91](https://github.com/mfgAkilae/nsgfw/issues/91) | Trace a Zone's logged flows to the deciding Rule, default or layer rule. | Check freshness, missing Flow Reader access, ten-minute caching and the five-slot limit (REST and Playwright). | #88 |
| [#92](https://github.com/mfgAkilae/nsgfw/issues/92) | Read per-Rule traffic hits over the Environment's configured window. | Check the hourly aggregate and the missing-data dash (REST with PostgreSQL and fake providers). | #91 |
| [#93](https://github.com/mfgAkilae/nsgfw/issues/93) | Draft a Rule from a flow and inspect flows that stricter Zone settings would stop. | Check placement at the end of the Current Change set's Rule base and both tightening scenarios (REST and Playwright). | #91, #89 |
| [#94](https://github.com/mfgAkilae/nsgfw/issues/94) | Detect a restored or copied database and gate writes in Recovery mode. | Exercise marker, newer tag and changed-identity triggers, restricted sign-in, sequence jumps and audit forking (REST with PostgreSQL and fake providers). | #69 |
| [#95](https://github.com/mfgAkilae/nsgfw/issues/95) | Review and resolve recovery differences before ending Recovery mode. | Exercise Move or Copy, per-Environment Handover after Copy, resolution actions and fresh sign-in to finish (REST and Playwright). | #77, #94 |
| [#96](https://github.com/mfgAkilae/nsgfw/issues/96) | Inspect scoped Health information and query probes on their dedicated port. | Check grouped permission, job, audit-chain and certificate problems and visibility by Scope (REST and Playwright). | #69 |
| [#97](https://github.com/mfgAkilae/nsgfw/issues/97) | Receive actionable inbox, e-mail and webhook notifications. | Trigger a failed Deployment, Drift, waiting Change set and expiry, and verify webhook secret handling (REST with PostgreSQL and fake providers). | #79 |
| [#98](https://github.com/mfgAkilae/nsgfw/issues/98) | Protect network paths the tool needs to operate. | Require a reason for an explicit closing change, block automatic closure and exclude the tool's own subnets (REST with PostgreSQL and fake providers). | #68 |
| [#99](https://github.com/mfgAkilae/nsgfw/issues/99) | Use one scoped Admin entry and a Setup checklist for missing configuration. | Check Role visibility and persisted Instance and Environment settings (REST and Playwright). | #66, #84 |

### Installation and live integration

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#100](https://github.com/mfgAkilae/nsgfw/issues/100) | Install an Azure Instance with a guided Terraform module, pinned image and separate migration job. | Test Terraform and OpenTofu with private networking and the supported IP-filtered public ingress (Nightly Azure). | #69 |
| [#101](https://github.com/mfgAkilae/nsgfw/issues/101) | Assign the Tool identity the required Azure roles and optional ASG and Flow roles. | Verify module assignments against the same action list used by the permission check (Nightly Azure). | #66 |
| [#102](https://github.com/mfgAkilae/nsgfw/issues/102) | Export any Version as documented JSON and follow the backup, recovery and exit runbook. | Check export contents and document 35-day geo-redundant backup and surviving Azure resources (REST with PostgreSQL and fake providers). | #64 |
| [#103](https://github.com/mfgAkilae/nsgfw/issues/103) | Enable nightly or manual Azure integration through a dedicated OIDC principal provisioned by a person. | Create and delete one NSG in the test subscription, keep IDs out of the repository and deny fork PR access. | #49 |
| [#104](https://github.com/mfgAkilae/nsgfw/issues/104) | Retest deferred Azure behaviour and compare measured lags with the configured Settle time. | Remeasure T1–T5 and subnet swaps, fail over half the Settle time, and check Drift reads and step-up (Nightly Azure). | #103, #69 |

### Approvals, multiple Environments and Terraform mode

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#105](https://github.com/mfgAkilae/nsgfw/issues/105) | Submit a Change set and collect Approval for every Affected Zone at its effective level. | Check four-eyes exclusions, fresh sign-in and current Roles and levels at Commit (REST and Playwright). | #83, #85 |
| [#106](https://github.com/mfgAkilae/nsgfw/issues/106) | Retain only applicable Approvals through Rebase and schedule an approved Commit. | Compare saved and current Previews and verify stage-one failure clears the schedule and notifies both people (REST and Playwright). | #105 |
| [#107](https://github.com/mfgAkilae/nsgfw/issues/107) | Make an Emergency Commit with a reason and review it afterwards. | Check fresh sign-in, visible findings, immediate Version creation and the Revert prepared after rejection (REST and Playwright). | #105 |
| [#108](https://github.com/mfgAkilae/nsgfw/issues/108) | Deploy across disjoint Environments while respecting cross-Environment Crossing flows. | Check per-Environment results, lease release while waiting and the effect of a failed predecessor (REST with PostgreSQL and fake providers). | #73 |
| [#109](https://github.com/mfgAkilae/nsgfw/issues/109) | Generate deterministic JSON per Terraform root module and apply it with the default HCL. | Compare output bytes in unit tests and apply on Terraform and OpenTofu with azurerm 4.x and 5.x in the nightly suite. | #56 |
| [#110](https://github.com/mfgAkilae/nsgfw/issues/110) | Bootstrap GitHub Terraform mode and deliver one Data contract PR per write-order step. | Verify branch protection, optional auto-merge and absence of direct ARM writes (REST with PostgreSQL and fake providers). | #73, #109 |
| [#111](https://github.com/mfgAkilae/nsgfw/issues/111) | Observe the merged Data contract in Azure before completing a Terraform step. | Exercise read-back, apply timeout and a newer Deployment arriving during observation (REST with PostgreSQL and fake providers). | #110 |
| [#112](https://github.com/mfgAkilae/nsgfw/issues/112) | Detect hand edits and repair Terraform Drift through the repository. | Compare base-branch files with the stored contract and inspect the Overwrite PR (REST with PostgreSQL and fake providers). | #111, #77 |
| [#113](https://github.com/mfgAkilae/nsgfw/issues/113) | Confirm Handover before adopting or swapping an NSG managed by another IaC writer. | Check evidence detection and retention of the confirming Author, time and evidence (REST and Playwright). | #74 |
| [#114](https://github.com/mfgAkilae/nsgfw/issues/114) | Run Terraform-mode bootstrap, step PRs and observation against Azure DevOps. | Exercise the Git-provider path with the Tool identity and the same step completion rules (REST with PostgreSQL and fake providers). | #111 |

### Scoped reads, Security layers, IPv6 and ASGs

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#115](https://github.com/mfgAkilae/nsgfw/issues/115) | Limit readable Rules and Zones to the principal's Coverage. | Check server enforcement for editors, expanded Change set visibility and stable global Rule numbers (REST and Playwright). | #84 |
| [#116](https://github.com/mfgAkilae/nsgfw/issues/116) | Waive one deny finding for one resource in one Change set with an administrator's reason. | Check waiver scope, review visibility, write attempt and Audit log entry (REST and Playwright). | #90, #105 |
| [#117](https://github.com/mfgAkilae/nsgfw/issues/117) | Inspect AVNM admin rules and NIC-level NSGs affecting a Zone. | Check the read-only bands in evaluation order and refresh on poll and full reconcile (REST and Playwright). | #88 |
| [#118](https://github.com/mfgAkilae/nsgfw/issues/118) | Warn when another Security layer blocks, overrides or bypasses a Rule. | Check severity, the named layer rule and the ability to Commit with a warning (REST and Playwright). | #57, #117 |
| [#119](https://github.com/mfgAkilae/nsgfw/issues/119) | Translate IPv6 Objects and Zones without mixing address families in one NSG rule. | Check dual-stack any, separate generated rules and `fc00::/7` as internal (Engine fixtures). | #54, #69 |
| [#120](https://github.com/mfgAkilae/nsgfw/issues/120) | Reference an externally managed ASG with same-VNet references or remote IP fallback. | Check IPv4 member reads, Adopt after membership changes, limits and zero writes to the external ASG (REST with PostgreSQL and fake providers). | #78, #54 |
| [#121](https://github.com/mfgAkilae/nsgfw/issues/121) | Manage an ASG object with a Managed ASG per VNet containing interface members. | Select VM, NIC and private endpoint members and verify Preview and private endpoint IP fallback (REST and Playwright). | #120 |
| [#122](https://github.com/mfgAkilae/nsgfw/issues/122) | Apply Managed ASG membership as ordered NIC joins and leaves around NSG writes. | Check IPv4-only changes, retained IPv6 configurations, combination cap and at most two writes per NIC (REST with PostgreSQL and fake providers). | #73, #121 |
| [#123](https://github.com/mfgAkilae/nsgfw/issues/123) | Adopt ASG member changes and remove stale fallback IPs. | Check deletion, changed member IP, closing-only adoption and in-place adoption exclusions (REST with PostgreSQL and fake providers). | #122 |

### Folders, upgrades, hosting and scale

| Issue | Outcome | Acceptance check | Prerequisites |
| --- | --- | --- | --- |
| [#124](https://github.com/mfgAkilae/nsgfw/issues/124) | Organize Rules into single-level Folders and persist each user's collapsed Folders. | Check moves, unique names and preservation of Approvals when generated NSGs stay unchanged (REST and Playwright). | #83 |
| [#125](https://github.com/mfgAkilae/nsgfw/issues/125) | Preserve Folder semantics during Rebase, Restore, Revert and Import. | Check competing edits, removed Folders, placement, the Author's Revert choice and Import placement (REST and Playwright). | #124, #74, #80 |
| [#126](https://github.com/mfgAkilae/nsgfw/issues/126) | Preview engine-upgrade differences through a Re-translation Change set. | Verify affected-Environment queues, absence of Reject and handling by emergency, expiry and automatic changes (REST and Playwright). | #105 |
| [#127](https://github.com/mfgAkilae/nsgfw/issues/127) | Run the same image on premises with Compose, PostgreSQL and a PEM-backed service principal. | Run the documented Compose installation by hand and record the result in the installation document. | #100 |
| [#128](https://github.com/mfgAkilae/nsgfw/issues/128) | Size the API and worker against the design estate under concurrent edits. | Load 10,000 Rules, 20,000 Zones and 10,000 Objects with 20 editors. Measure Preview p95 against 2 s up to 200 NSGs and 60 s with progress above 200. | #63, #73 |
| [#129](https://github.com/mfgAkilae/nsgfw/issues/129) | Hand over Change sets, take over or dismiss tool-owned sets and edit their metadata. | Check former-owner co-editorship, dismissal reasons, filters and audited metadata edits preserving Approvals (REST and Playwright). | #83, #79 |

## Deferred empirical checks

Each row gives the working default, its implementation owner and the first feature that can supply a live case. Row numbers follow the [research table](../research/empirical-checks.md#deferred-checks-nightly-integration-tests).

| Row | Empirical question | Behavior pending evidence | Implementation | Earliest #104 coverage |
|---:|---|---|---|---|
| 1 | Service tags in a prefix list (U6) | Emit each tag in a separate NSG rule. | #52, #54 | With #69, try two tags and a tag with a CIDR. |
| 2 | ASG/prefix combinations, multiple ASGs and cross-VNet membership (U7/U8/U11) | Separate ASGs from prefixes on the same side. Chunk ASGs by 10. Reduce to one if required. Use member IPs outside the VNet. | #52, #120 | With #120, verify side combinations, chunking and scope. |
| 3 | `If-Match` on NSG, subnet and NIC PUTs (ARM U4) | Compare a fresh GET before writing and check `resourcechanges` for lost updates afterwards. | #69, #76, #122 | Start with NSG and subnet PUTs in #69. Add NIC PUTs in #122. |
| 4 | NSG PUT omitting `securityRules` (ARM U1) | Send the complete `securityRules` list on every NSG write. | #69 | With #69, compare omission and an explicit full list. |
| 5 | Address, default-rule and port-range limits (U16/U17/U10) | Allow 1,994 custom rules and 6,000 prefixes per side per NSG. Keep the documented private-endpoint product limit. | #52, #72 | With #69, measure the ARM limits behind the engine's counts. |
| 6 | T10 IPv6 membership match and leave | Use member IPs for IPv6 and check actual data-plane traffic. | #119, #120, #122 | Exercise dual-stack ASG flows with #120. Include IPv6 leave/Overwrite with #122. |
| 7 | AKS Azure CNI pod IPs and node-pool ASGs | Do not assume pod IPs match the node pool's ASG. | #120 | #120 External ASG with non-overlay AKS members. |
| 8 | AKS Azure CNI Overlay, Deny-all and Extra prefixes | Keep documented outbound Rules and the onboarding warning. | #53, #54, #68, #89 | With #69, check the onboarding policy on an Overlay subnet with Extra prefixes. |
| 9 | Deny-all, platform DNS and IMDS | Treat platform DNS and IMDS as documented. Use explicit service tags to filter them. | #51, #53, #68 | With #69, exercise the platform exceptions and tag-targeted Rules. |
| 10 | `flushConnection` and existing flows (U14) | Keep the Environment setting off by default. | #69 | With #69, measure preservation of allowed flows and the time to re-evaluate flows before reviewing the default. |
| 11 | Delete an ASG still referenced by an NSG rule | Assume Azure rejects the deletion. Remove references before deleting the ASG. | #56, #122 | #122 Managed ASG deletion. |
| 12 | Protocol `*` with a port range | Import TCP and UDP Service objects and emit a warning Import note. | #58, #74 | With #74, compare traffic decisions of the imported rule and its translation. |
| 13 | NSG association on GatewaySubnet, RouteServerSubnet and AzureFirewallSubnet | Keep all three subnets ineligible for onboarding. | #67, #68 | With #69, observe the ARM response in a disposable fixture for each subnet type. |
| 14 | `checkPolicyRestrictions` coverage and `RequestDisallowedByPolicy` | Apply scope, exclusions and enforcement filters in the tool. A write-time denial fails that Deployment. | #69, #90 | With #90, cover NSGs, children, inherited assignments, DoNotEnforce, notScopes, exemptions and the real denial payload. |
| 15 | Reader access to policy objects in ancestor management groups | Display IDs when names cannot be read. | #90, #101 | #90 Policy findings under an inherited assignment. |
| 16 | Linked access for subnet, NIC and private endpoint PUTs (ARM U10/U15) | Omit the five pending join actions and name the missing action on `LinkedAuthorizationFailed`. T9 established the approval right for auto-approved endpoints. nsgfw uses their IPs. | #66, #101, #121, #122 | Start with row 30. Add ASG/NIC cases at #122. Keep any private endpoint PUT in the test fixture. |
| 17 | Resource Graph actions, `permissions/read` and LRO status | Include the documented/preliminary actions in the role definitions and self-check. | #66, #67, #69, #101 | With #66 and #67, check Reader inventory and self-check. With #69, verify Reader polling of a Writer operation. |
| 18 | Graph `User.ReadBasic.All` and group filtering | Keep sign-in available and fall back to principal object IDs for the picker. | #59, #84 | With #84, exercise user and group lookup under the configured Graph permissions. |
| 19 | PostgreSQL Entra token lifetime, expired connections and Container Apps Job | Refresh credentials for each new connection. The migrate job uses its own schema-owner identity. | #49, #100 | With the #100 hosted installation, exercise pool renewal and the separate migrate job. |
| 20 | Outbound security admin rules relative to NIC NSGs | Show the documented order with a note. The AVNM security-user-rule band is Later. | #117, #118 | With #117, compare effective outbound order with the displayed bands. |
| 21 | Terraform ASG destroy order, foreign-managed subnet update and `securityRules` plan | Keep one PR per write step and require evidence and Handover before adopting a foreign-managed resource. | #109, #110, #113, #122 | Check the #109 plan and `azapi_update_resource`, #113 Handover, and #122 ASG teardown (row 35). |
| 22 | Flow logs and Traffic Analytics (Flow 1–3, TA 1–13) | Parse tolerantly. The Flow view and hits show “—” for missing data. | #91, #92 | With #91, check AclRule/truncation, AclGroup, subnet IDs, values, access modes, token/workspace ID, lag, billing and Resource Graph. Check double counting with #92. |
| 23 | NSG PUT lag to a private endpoint with network policies | Wait 30 s after the NSG write before the next ordered write on this path (configurable). | #73 | With #73, measure post-Succeeded lag to the endpoint against half its applicable Settle time. |
| 24 | T4 lag in a second region | Use the instance-wide Settle time (10 s by default) and the documented private-endpoint override. | #73, #122 | With #73, repeat NSG, NIC, subnet and private endpoint measurements in a second region. |
| 25 | T10 cases 1 and 4, IPv4-only ASG write on a dual-stack NIC | Keep IPv4 ASG references and IPv6 member IPs. Fall back to member IPs for the entire dual-stack member if either supported path fails. | #119, #120, #122 | With #122, repeat the ARM write and the azurerm association on the tested provider majors. |
| 26 | `ComputeResources` coverage and lag (ARM U11) | Each Drift poll queries scale-set and AKS interfaces of External ASGs, diffs observed inventory, and reconciles in full every 24 h. | #76, #120 | With #120, measure completeness and delay against the full inventory. |
| 27 | Subnet NSG association change/removal in `resourcechanges` (ARM U13) | Each Drift poll reads the NSG reference of every Zone's subnet from `resources`. | #76 | With #76, compare change events and their resource IDs with the current association. |
| 28 | AVNM Resource Graph row visibility and missing rights | Use effective-rule REST reads at full reconcile and Submit. Use Resource Graph for the fast poll and report missing read access. | #76, #105, #117 | With #117, compare the two interfaces under known-good and missing grants. |
| 29 | Step-up `auth_time` and `prompt=login` | Enforce freshness server-side. Refuse step-up and flag Health without the claim. `max_age=900` is a hint. | #85, #96 | With #85, exercise optional-claim issuance and renewal by fresh sign-in. |
| 30 | Five omitted joins on subnet/NIC PUTs with existing linked resources | Keep the five candidate joins out of Writer and report the specific missing action. | #66, #101 | Exercise a subnet with route table, NAT gateway and service endpoints and a NIC with NSG, public IP and load-balancer pool. |
| 31 | ICMP match on ICMPv6 | Emit the ICMP rule and a warning for an ICMP Service object on a dual-stack Zone. | #119 | With #119, compare ICMPv6 traffic with the generated rule. |
| 32 | Container Apps image pinned by digest | Pin by digest and retain a unique release tag as fallback. | #100 | With #100, verify the reference resolved by the running revision. |
| 33 | Terraform starts and waits for the migrate job on an image change | Run migrations before a new revision and refuse application startup on an old schema. | #49, #100 | With #100, observe job completion, rollout order and the stale-schema gate. |
| 34 | `checkPolicyRestrictions` modify and deployIfNotExists | Classify by `policyEffect`. Test responses that share `result: Required`. | #90 | With #90, compare responses for modify, deployIfNotExists and Deny. |
| 35 | Terraform `create_before_destroy` and ASG reference removal | Set `create_before_destroy` on Managed ASGs and delete them in the last PR. | #109, #110, #122 | With #122, record the actual order of the NSG update and ASG destroy inside one apply. |
| 36 | OpenTofu for `infra/` and default HCL | Treat Terraform 1.7+ as the tested baseline until the corresponding OpenTofu runs pass. | #100, #101, #109 | With #100 and #101, apply both infrastructure modules. With #109, apply the default HCL on the Terraform/OpenTofu provider matrix. |

In addition to these 36 deferred rows, #104 repeats T1–T5 and the T7 subnet swap. Fail the run if lag after `Succeeded` exceeds half the applicable Settle time. #96/#100 verify the separate health port under internal ingress and public ingress with an IP filter.

The hosting suite also repeats MSAL authorization-code redemption with the federated managed identity (T6) from #59 on the #100 installation. Record the actual token exchange with sensitive values redacted.
