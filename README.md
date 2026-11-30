# nsgfw

nsgfw is a firewall console for Azure Network Security Groups. The [architecture](docs/design/architecture.md) describes the product and its package boundaries. The [implementation backlog](https://github.com/mfgAkilae/nsgfw/issues/48) tracks its delivery.

## Azure installation

Use the [guided Instance installation](infra/installation/README.md) with the release image digest.

## On-premises installation

Use the [Docker Compose example](infra/compose/README.md) with PostgreSQL and a mounted Entra certificate.

## Local development

Use Node.js 24, pnpm 10.32.1 and PostgreSQL. From the repository root, run:

```sh
pnpm install --frozen-lockfile
pnpm build
```

Set `DATABASE_URL` in the process environment to a PostgreSQL database you control. Run the migration with the schema owner's connection. Start the app with the runtime connection, which needs read access to the schema version. For example, once the appropriate environment is active for each command:

```sh
node apps/server/dist/index.js --role migrate
node apps/server/dist/index.js --role all
```

The console listens on `APP_PORT` (default 8080). The separate `HEALTH_PORT` (default 8081) serves `/livez` and `/readyz`. The image accepts the same role arguments. Use `--role api` or `--role worker` to run the roles in separate processes.

Keep `HEALTH_PORT` internal. Point container liveness probes at `/livez` and readiness probes at `/readyz`. Both return an empty body. Liveness checks the process alone. Readiness checks PostgreSQL and the required schema.

On the app port, **Admin → Health** reads `GET /api/health/readiness` and `GET /api/health/audit-chain` using the existing Session or bearer access. Instance-scoped Roles see the full report. Other signed-in Roles see permission problems and affected committed Zones within their current Scopes. The job report groups retries, failures from the last 24 hours and active jobs past their deadline by queue. Health checks the certificate and matching private key from the same Entra sign-in PEM. A usable certificate triggers a warning within 30 days of expiry. The API reads the PEM from its mounted path on refresh, so rotation takes effect without a restart.

### Console sign-in

Configure the following environment settings on the API process. Register the exact `PUBLIC_ORIGIN/auth/callback` URL as a **Web** redirect URI in the single-tenant Entra app registration. Define the `InstanceAdmin` app role and assign it to the administrators who need access to the console.

| Setting                                 | Value                                                                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUBLIC_ORIGIN`                         | The HTTPS origin where users open the console.                                                                                                                           |
| `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID` | The tenant and application (client) IDs of the app registration.                                                                                                         |
| `ACCESS_CONTACT`                        | Initial access contact for signed-in users without a Role. An Instance admin can change it under **Admin → Instance**.                                                   |
| `ENTRA_CERTIFICATE_PATH`                | For certificate authentication, the path to the read-only mounted PEM containing the certificate and private key. Register its public certificate with Entra.            |
| `ENTRA_MANAGED_IDENTITY_CLIENT_ID`      | For managed identity authentication in Azure, the client ID of the user-assigned managed identity configured as a federated identity credential of the app registration. |

A configured serving replica checks the Tool identity and the tenant's managed resource Version tags before serving. A worker requires the Tool credential to complete this check. After database recovery, pass the restore source and UTC time in `NSGFW_RESTORE_MARKER` on every replica. An upgrade carries existing serving-role grants forward. For fresh databases, grant SELECT and the listed UPDATE columns on `instance_recovery` to both serving roles, as shown in the [runtime grants](scripts/test-image-roles.sql). See the [recovery runbook](docs/runbooks/backup-recovery-exit.md).

Choose one credential method. With sign-in unconfigured, the console shows its signed-out screen. After sign-in, the browser holds an HTTP-only Session cookie. Theme and language preferences are stored per user in PostgreSQL. See the [identity decision](docs/adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md) for the identity setup.

### Scoped access

Open **Admin → Access** to assign a viewer, editor, approver or admin Role to an Entra user, service principal (including a managed identity), or group. Select the Instance, an Environment, subscription, VNet or committed Zone. Each Role includes the lower Roles and applies to descendant Scopes. Search Entra by name or enter the object ID. The Entra `InstanceAdmin` app role grants admin at the Instance and provides the bootstrap path.

Each Role change and its Audit Entry commit together. In **Admin → Audit log**, search for the principal's object ID to see who changed the assignment, the previous and new Roles, and the affected Scope. Repeating an assignment leaves its history unchanged.

The app registration uses application permissions `GroupMember.Read.All` for transitive group membership, `User.ReadBasic.All` for user lookup and `Application.Read.All` for service principal lookup and membership. The API resolves all membership pages at sign-in and again on the first request after 15 minutes. When Graph fails, group assignments grant no access until a successful refresh. Direct assignments continue to apply. The API checks current assignments on each request and again before publication. After migration `013-scope-assignments`, grant API and combined runtime roles SELECT on `access_scope` and SELECT, INSERT, UPDATE and DELETE on `scope_assignment` alongside their existing Session privileges.

### Script and CI access

Fetch `GET /api/openapi.json` without credentials for the OpenAPI 3.1 document. It lists the registered API operations, request parameters and bodies, and authentication schemes. The Audit export operation documents its NDJSON response and checkpoint headers.

Configure the API app registration for version 2 access tokens, expose the delegated scope `access_as_user`, and enable the optional `idtyp` **access token** claim. A delegated client requests `api://<client-id>/access_as_user`. A service principal or managed identity requests `api://<client-id>/.default`. Assign Roles using the principal's tenant object ID. [Microsoft Entra optional claims](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference)

Send the access token as `Authorization: Bearer <token>`. The server verifies the configured tenant issuer, RS256 signature, client ID audience, token times and token type. An invalid Authorization header returns 401 even when a Session cookie is present. A verified caller uses the same scoped Role assignments as the console. Workspace, Zone and Version reads apply the same Coverage as the console. A first script read creates no console preferences. Replicas share directory membership for 15 minutes. A failed lookup drops group grants and retries on demand after 30 seconds. One replica refreshes a principal at a time. If it stops mid-lookup, another can take over after 30 seconds. Role assignment and Approval level changes require a browser Session.

For each tenant and object ID with no Role, the first five authenticated requests per UTC clock hour return 403. Further requests return 429 with `Retry-After` in seconds until the next hour. Every denied request counts, including retries. A newly assigned Role applies on the next request, even within a limited hour. Revocation resumes the existing count. PostgreSQL holds the open counter across restarts. After the hour closes, audit delivery appends one `bearerNoRole` entry with the hour and final count. Reapply the audit runtime grants after migrations `015b-bearer-access` and `015c-bearer-refresh` have run.

Changing a Role assignment or the Instance Approval level requires an interactive Session and an ID token with a verified `auth_time` at most 15 minutes old. Configure the optional `auth_time` ID token claim on the sign-in app registration. **Admin → Health** reports whether the current Session received a valid claim. Sessions created before migration `015a-session-auth-time` can continue normal work and must confirm sign-in for these actions. Drain older API replicas before relying on this enforcement. The console keeps the selected change while Microsoft confirms sign-in. The API then rechecks the current grant, Scope and assignment or Approval level before applying the change. The migration preserves existing assignment writers’ access to the per-assignment generation. For new runtime roles that manage assignments, grant SELECT, INSERT and UPDATE(generation) on scope_assignment_generation.

### Environment onboarding

**Admin → Setup** lists the outstanding steps for the Instance. Each step opens the corresponding console page. An Instance admin can hide the checklist and reopen it under **Admin → Instance**. The alert channel stores a recipient or a Key Vault secret name for the webhook. Setup reports whether a channel has been configured. Delivery belongs to the notification service.

An Environment admin can edit the naming patterns, Drift poll interval, `flushConnection`, automatic Overwrite and hits window in their Environments. Automatic Overwrite applies to lost subnet associations and marker tags. Instance admins manage the access contact, both Settle times, management ports and Managed NSG warning threshold. Commit records the effective settings in the [Version export](docs/version-export.md).

To onboard an Environment, open **Admin → Environments** with the admin Role in the instance Scope. Choose a management group ID or enter subscription IDs. Check Azure access, set the Managed NSG and resource group patterns, then save. Saving repeats the check against current membership. A verified Reader is required. Missing Writer actions appear beside the subscription where they are needed. The Environment keeps its ARM Deployment mode.

The API exposes `GET /api/environments`, `POST /api/environments/check` and `POST /api/environments`. Both POSTs take the same settings and require Instance admin access. Cookie callers must send the console Origin. The check endpoint returns a report without saving. Each role and scope lists confirmed missing actions and actions that could not be verified. Onboarding returns 422 for an unsuccessful Reader or inventory check, 409 for overlapping or concurrently changed scopes and 503 when an existing management group's membership cannot be established.

Configure the Tool identity on both the API and worker processes with the Entra identity settings above. The worker does not need the browser origin or access contact. In Azure the user-assigned managed identity requests its own ARM token. On-premises the service principal uses the mounted certificate. Each subscription must belong to the configured tenant.

The worker checks for overdue work on startup and every minute. Results are due for renewal after 24 hours. If current membership cannot be established or two scopes overlap, the worker records the failure and retains the previous reservations.

The Azure adapter reads each management group with its direct children and traverses nested groups. This uses the Reader's existing management group action. Each permission page is consumed before the adapter reports missing grants. The Azure team's subscription example uses the scope-relative ARM Permissions operation. Microsoft's generated REST reference lists resource and resource-group overloads. The management-group permission check uses the published management-group scope syntax and still requires confirmation in the dedicated Azure integration gate. A failed or incomplete response leaves the scope unverified. Flow Reader and ASG Writer apply when a workspace or tool-written ASG membership is configured. [Management Groups – Get](https://learn.microsoft.com/en-us/rest/api/managementgroups/management-groups/get?view=rest-managementgroups-2020-05-01) · [Azure's scope-relative permissions check](https://github.com/Azure/osdu-spi-stack/blob/03121ac534b4f218fa7d8e9912e86c786e517e73/docs/decisions/035-deployer-permission-model.md) · [Permissions REST API](https://learn.microsoft.com/en-us/rest/api/authorization/permissions?view=rest-authorization-2022-04-01) · [Management group scopes](https://learn.microsoft.com/en-us/azure/governance/management-groups/manage#reference-management-groups-from-other-resource-providers)

#### PostgreSQL worker grants

Opening a Zone's **Flows** tab requests Traffic Analytics for the selected direction and time window. The Tool Identity reads effective VNet, subnet and NIC flow-log configurations and looks up each referenced workspace's customer ID. Assign the conditional **nsgfw Flow Reader** role at those workspaces with the [Environment access module](infra/environment-access/README.md). Five PostgreSQL advisory slots bound concurrent queries across API replicas. The API rechecks the Viewer scope on cache hits and after provider reads. Successful responses are reusable for ten minutes; expired entries are removed on the next uncached query. The table shows up to 500 aggregates ordered by flow end time and retains unmatched ACL names for inspection.

Run `--role migrate` as the schema owner. It provisions the permission and inventory sweep queues (every minute), the per-Environment inventory queue, the regional service-tag queue (midnight UTC) and the pg-boss compatibility queue. On startup the worker checks for overdue work. The service-tag job discovers VNet regions across Environment subscriptions and replaces each regional snapshot after all ARM pages have been read. After migration, use the owner's psql connection to apply the [worker grants](scripts/grant-pgboss-runtime.sql) to the non-owner database role used by `worker` and `all`. Apply the [Health grants](scripts/grant-pgboss-health.sql) to a separate API-only login. Serving roles also read `kysely_migration`, and the worker needs DML on `environment`, `environment_member`, `permission_check` and `service_tag_catalog`. The API reads the service-tag catalog. Both API and worker need SELECT, INSERT and UPDATE on `azure_read_budget` for shared read throttling. The API and combined serving role need SELECT, INSERT, UPDATE and DELETE on `zone_flow_cache` after migration 024. The Rule hits queue checks hourly measurements for each Environment. After migration 025 the worker needs SELECT, INSERT and UPDATE on `environment_rule_hits` and the API needs SELECT. The worker needs SELECT, INSERT and UPDATE on `network_observation`. The API reads observations and may update `complete` and `next_read_at` when Environment membership changes. Migration 037 grants readers of `network_observation` SELECT on `inventory_poll` and `inventory_zone_flag`. The inventory worker also needs INSERT and UPDATE on `inventory_poll`. The deployment worker needs UPDATE on `arm_deployment.inventory_skipped`.

The first inventory read becomes due when an Environment is saved. The worker verifies Reader access on every member subscription, checks the membership of management-group Environments and requires a subscription row for each requested scope. It follows every Resource Graph page before publishing a complete snapshot. Successful reads become due after 24 hours. Incomplete reads preserve the last complete snapshot and become due again after five minutes. Set `NSGFW_TOOL_SUBNET_IDS` to the comma-separated ARM IDs of the subnets hosting this Instance. The Zones overview shows those subnets and their exclusion reason. Observations are independent of the inventory pinned by a committed Version.

```sh
psql -v runtime_role=nsgfw_runtime -f scripts/grant-pgboss-runtime.sql
psql -v api_role=nsgfw_api -f scripts/grant-pgboss-health.sql
```

The script replaces earlier direct queue grants in one transaction. Check effective privileges with the [PostgreSQL 17 assertions](scripts/test-pgboss-runtime.sql) on the worker connection. Remove broader inherited or public grants at their source. The owner retains queue definitions, the schema version and the background migration commands in `bam`. Workers can advance cron, flow and monitor timestamps on the version row, update schedule cursors and queue counts, and process jobs. The pg-boss 12.40.0 startup patch reads the compatibility queue when migrations are disabled. Index rebuilds run under owner control.

Recheck the grants and the image test with each pg-boss upgrade or partition change. All three current queues use `job_common`. pg-boss addresses it directly for fetch, retry and cleanup, and uses the partitioned parent `job` for scheduled inserts and dependency resolution. The script stops before replacing grants if it finds a dedicated job partition. Review the partition's runtime operations and add its explicit grants and assertions before rollout. Preserve the startup patch until the pinned scheduler supports a pre-provisioned queue. When upgrading from the previous grants, replace workers that still call `create_queue` at startup before withdrawing their access.

#### Audit log

After each migration and before starting the new revision, use the schema owner's psql connection to apply the audit grants to **each** API and worker login. Pass the login used in that deployment.

```sh
psql -v runtime_role=nsgfw_api -f scripts/grant-audit-runtime.sql
psql -v runtime_role=nsgfw_runtime -v audit_worker=true -f scripts/grant-audit-runtime.sql
```

Authenticated API and worker processes check the login and the roles it can assume. The runtime owns no permanent table, reads and inserts Audit entries and advances the stdout checkpoint. The API can request verification. Pass `audit_worker=true` for each worker or combined login so it can publish verification results. For a dedicated worker login, also pass `-v bearer_api=false` so it can finalize hourly denials without writing membership or counting requests. Authenticated API and combined processes check both bearer tables before serving. Remove conflicting role memberships or grants before startup. Leave the migration credential with the one-shot migrate process.

Admin → Audit log lists each entry and its two hashes. Filter by action kind, Scope, date range, actor, subject, description or ticket. A successful domain change commits atomically with its Audit entry. Zone onboarding records the editor and the Zone, VNet and Environment Scopes. A Commit that finds changed inventory pins records the new Preview revision together with the pin changes. Signed-in principals denied console access and authenticated failed change attempts also appear in the log. Read-only previews, session keepalives, queue leases, authentication challenges and periodic refreshes of unchanged inventory are operational state. The log stores no request bodies, headers, session identifiers or OAuth material.

Each committed entry goes to stdout as one JSON line. An independent delivery checkpoint retries pending lines after a restart. A crash between stdout delivery and the checkpoint can repeat an entry with the same ID and hash. The SHA-256 input is the UTF-8 JSON array `["nsgfw-audit-v1", id, timestamp, tenantId, actorId, actor, kind, action, subject, reason, ticket, result, scopes, setId, previousHash]`. The ID is a decimal string, the timestamp is ISO UTC with milliseconds and Scopes are unique sorted strings. The first previous hash and absent tickets or Change set IDs use JSON null.

**SIEM pull.** `GET /api/audit-log/export?after=0&limit=200` returns the global chain in ascending ID order as `application/x-ndjson`. The collector needs viewer or higher at the instance Scope. Direct assignments, Entra group assignments and the Entra `InstanceAdmin` app role supply that access. Send the collector’s bearer access token in the Authorization header.

1. Keep IDs as decimal strings. Each response supplies `X-Audit-Through` (the committed high-water ID), `X-Audit-Next` (last returned ID, or the input position for an empty page) and `X-Audit-Has-More`. The maximum page size is 1,000.
2. Durably store the entries before checkpointing the last ID and hash. On the next page send `after=<last ID>&afterHash=<last hash>&through=<original high-water ID>`. Retry the same request after a failure. Deduplicate on ID and hash within the same chain.
3. After the final page, omit `through` to poll for subsequent appends. Keep sending `afterHash` with the checkpoint. A missing high-water ID beyond the current tail or a changed checkpoint hash returns HTTP 409. Preserve the external tail and reconcile a recovered database against it before resuming. A recovery entry must still link to the restored predecessor.

**Verification.** Admin → Audit log and Admin → Health show the last completed check, its high-water ID, number of entries inspected and first broken ID. `GET /api/health/audit-chain` exposes the same result to instance viewers. An instance admin can choose **Verify now** or send an authenticated `POST /api/audit-log/verify`. HTTP 202 confirms PostgreSQL recorded the request. The worker checks on startup and every minute for a pending request or the first verification due that UTC day. It scans from genesis, checks the hash of the previously verified tail and reports missing entries up to the highest ID it has seen. A restore of the entire database also restores those checkpoints. Keep the independent SIEM checkpoint for comparisons across restores. If the worker stops during the scan, PostgreSQL rolls back the incomplete result and the next worker retries. A broken chain also emits an `auditChainBroken` event on stderr.

#### Working with Change sets

The first edit creates a private Change set. Use the name in the commit bar to switch drafts or choose **New Change set**. The **Change sets** page lists the open sets you own and those shared with you. **Make current** selects the draft that receives your next edit across Sessions. In its details, the Change set owner can add or remove a co-editor by Entra object ID. An editor can update the description and ticket there. At Commit, the committer needs the editor Role in each Affected Zone at level none. Zones at level approver or four-eyes need a current Approval. Removing a co-editor ends access immediately and preserves their Edit attribution.

`GET /api/change-sets` returns the visible open sets and the current edit token. Use that token in the JSON body for `POST /api/change-sets`, `PUT /api/change-sets/{id}/current`, and the owner's `PUT` or `DELETE /api/change-sets/{id}/co-editors/{objectId}`. A stale token returns HTTP 409. After Commit, each person who had that set selected moves to a remaining open set when one is available. Owned sets take precedence.

Under **Admin → Access**, select the Scope to set its Approval level. A Scope admin can tighten its level. Loosening requires an admin of a parent Scope. The most specific override applies. A Change set with no Affected Zones follows the Instance setting.

Migration 035 links each Approval to its immutable Preview revision. New Approvals also retain the Preview projected for that approver and the reviewed description and ticket. **Review** compares the approved and current NSG rules per visible Zone. A clean Rebase keeps Approval across priority renumbering and generated name changes. Changed rule content resets that Zone. Resolving a Rule conflict or editing policy reopens the Change set. Layout-only Folder edits retain the reviewed state as described in ADR 0021.

The owner or a co-editor can select **Schedule Commit** in the Commit dialog and enter a UTC date and time. The commit bar offers **Move schedule** and **Cancel schedule**. The worker checks due schedules on startup and every minute. It uses the scheduling principal's current participation, Role assignments, fresh group evidence and Approval levels, then runs the normal Stage 1 pre-check. Recovery pauses execution. A Stage 1 denial clears the schedule and posts one Inbox notice per distinct committer and owner. The Change set remains Approved and can be scheduled again. Migration 035 and the fresh installer in `scripts/grant-serving-roles.sql` derive schedule grants from existing capabilities. For a fresh split installation, pass `-v dedicated_publisher=true` to `scripts/test-image-roles.sql` to provision the worker without co-editor invitations. The default split worker and combined login retain their invitation rights. After provisioning a custom dedicated publisher, the migration owner runs `SELECT grant_commit_schedule_roles()`. A publisher with Version INSERT (including column-level INSERT on `version_commit.actor_name`) and read-only co-editor access gets SELECT and DELETE on `scheduled_commit`, UPDATE on its `id`, `description` and `ticket` columns, and SELECT and INSERT on `scheduled_commit_notice`. Only co-editor inviters get schedule creation and full schedule editing.

The Preview endpoint returns an `approvalKey` for the current reviewer. The `approve` decision requires this key to bind that request to the displayed Preview, eligible Scopes, description and ticket. A missing or stale key returns HTTP 409. For the 034→035 cutover, run the migrate role before sending traffic to 035. Once the migration commits, the database requires both a displayed Preview snapshot and its digest on every new Approval row. A write from a 034 replica that omits them rolls back. Switch Approval reads, decisions, sign-in callbacks and publishers to corrected 035 replicas before reopening writes. Clients with a Review or a step-up in flight on 034 must reopen the Review, read the new key and retry. A pre-035 publisher is fenced while an open Change set has an active Approval. Historical Previews remain readable, and the migration preserves historical ARM rule content where the recorded Preview and pinned Version establish it.

For REST clients, `POST /api/versions/schedule` accepts the ordinary Commit payload plus `"schedule":{"at":"2030-01-15T09:00:00Z"}` and returns HTTP 202. Read `schedule.id` and `schedule.at` from `GET /api/change-sets/current/preview`. Pass that ID as `schedule.previousId` to move the Commit, or use `DELETE /api/change-sets/{id}/schedule/{scheduleId}` to cancel it. `GET /api/change-sets/schedule-notices` returns the authenticated principal's failures.

Migration 036 adds Emergency Commit and post-commit review. In the Commit bar, **Emergency Commit** shows the Policy findings for the current Preview. An Admin for each Scope missing Approval supplies an incident reason, a reason for each blocking finding, and a fresh interactive sign-in. The Commit creates a Version with the reviewed exceptions. Reviewers can approve it afterwards or reject it with a reason. Rejection prepares a Revert Change set that goes through Policy and Approval before publication. The new Version also rebases other open Change sets and rechecks their approved Previews.

Run the migrate role before switching the API and worker to 036. The migration derives access to `emergency_commit` from the existing `version_commit` grants. Use the matching grants in `scripts/grant-serving-roles.sql` when provisioning new runtime logins. The Emergency Commit endpoint is `POST /api/versions/emergency` and requires a browser session. Scheduling uses its own endpoint and runs the regular Stage 1 pre-check when due.

Migration 038 checks the latest Version against the image's Translation engine using its pinned inventory. A change in emitted NSG rules opens a tool-owned Re-translation in the review inbox. Ordinary Commits that touch its Environments wait in the existing durable schedule. Reviewers can Approve the Preview. At Approval level none, an editor uses **Create Version** in the inbox Review. An Emergency Commit, automatic Allow Rule expiry or automatic Adopt carries the Re-translation in its affected Environments and records Approval afterwards. Recovery pauses preparation and publication. Installers using column-level grants can run `select grant_retranslation_runtime()` as the schema owner after provisioning their serving roles. The migration invokes the same SQL for existing roles.

The owner opens **Review** and chooses **Submit**. Approvers find the request on **Change sets**, review the Preview, and approve, withdraw, or reject with a reason. One Approval covers the eligible Affected Zones. Four-eyes excludes everyone who contributed an Edit. Changing a Scope level or approving requires a fresh interactive sign-in.

Apply migration 023 after 022 and 022a. During the rolling upgrade, private drafts stay available and invitations are disabled. Drain all preceding API and combined replicas, including in-flight requests. After every serving replica supports co-editors, the migration owner enables invitations with `UPDATE instance_commit_policy SET sharing_enabled = true WHERE singleton`. Once shared selections exist, keep all serving replicas on a sharing-compatible version. API and combined runtime roles need SELECT, INSERT and DELETE on `change_set_coeditor` and UPDATE on `change_set.description` and `change_set.ticket`. They read `version_commit.set_id` to list open sets and the archived operation payload, kind, revision and superseding revision in `superseded_operation` to project retained Previews and recognize Authors after Rebase. If Commit uses column-level INSERT grants, include `version_commit.actor_id`.

#### Change set Preview

Rule and Zone reads follow current direct and group Roles through the Scope tree. The Rule table keeps global Rule numbers and shows how many rows the reader can see. An open personal Change set also shows Rules that overlap its Author’s added or edited Rules in source, destination and service. Zone names remain available in reference pickers. Zone details, Preview resources, usage counts and Version differences follow the read filter. Version JSON export requires a Role in the instance Scope. Version comparisons use the same public settings schema as export, including for older Versions.

Each Rule or Object edit updates the Change set's Preview request in the same PostgreSQL transaction. After 500 ms without another edit, a worker thread in `api` or `all` replays the revision against its base Version. The commit bar reads counts from `GET /api/change-sets/current/preview`. Review reads the cached edits, resource changes and ordered writes from `GET /api/change-sets/{id}/previews/{revision}`. Both routes resolve the requesting principal from the Session or Bearer token. The owner and invited co-editors with the editor Role can read the Preview. A newer Edit cancels an active computation. Completed artifacts remain available after Discard under the same access checks.

Migration 008 adds the Preview cache, Version translation snapshots and resource-level Deployed state. Before accepting edits after migration, grant the API database roles SELECT, INSERT, UPDATE and DELETE on `preview_request`, SELECT and INSERT on `change_set_preview`, and SELECT on `version_translation` and `deployed_state`, alongside their existing access to Change sets, Versions, Environments and network observations. A PostgreSQL trigger schedules edits from older API replicas during a rolling upgrade. The write plan uses the stored Deployed state. Missing subnet or attached NSG state blocks the Preview and identifies the missing resource in Review.

#### Zone settings and Internal address space

Open a managed Zone and select **Settings** to edit its Egress posture, Extra prefixes or Inherited defaults. Save to your Change set, then open **Review** to inspect the Preview. An Extra prefix inside the Zone’s own subnet is invalid. An overlap with another readable Zone’s subnet is allowed and the warning identifies both prefixes and the other Zone. A posture change affects its own Zone.

Under **Admin → Internal address space**, a reader with an Instance Role can inspect the prefix list. An editor at the Instance Scope can draft an update. The **Instance** settings page links to Internal address space and Tool paths. Changing the Internal address space creates a new Preview revision and requires confirmation for that revision if it closes a Tool path. The Preview includes every destination-enforced Zone and Commit applies the ordinary Approval policy. Concurrent changes to the same Zone or to the Internal address space use the Rebase conflict dialog.

Migration `019-policy-settings` lets Rebase record an Internal address space conflict. On upgrade it copies DELETE grants from `zone_operation` to `internal_space_operation`. For newly provisioned runtime roles that resolve conflicts, grant DELETE on both tables alongside their existing SELECT and INSERT privileges.

#### Commits and Versions

An admin in the Instance Scope can change the Instance Approval level under Admin. It starts at **Four-eyes**. Select **None** to allow a person with the editor Role in every Affected Zone to commit directly. A Change set with no Affected Zones needs the editor Role at the Instance. The Approver and Four-eyes levels require the Approval workflow.

With a ready Preview, choose **Commit**, enter a description and optionally a ticket. Repeating the same successful request returns the published Version. **Versions** records who committed, when, why and with which engine version.

Select two Versions to compare their Rule base, generated NSG rules, pinned inventory and non-secret Instance settings. The Version records the target policy. Deployed state advances after resource writes.

Publication rebases every open Change set. When Edits conflict, an Author of that Change set opens **Resolve conflicts**, chooses a whole entity or a Rule position, and reviews the new Preview before Commit.

Use **JSON** on a Version row to download the recorded policy, generated NSG rules and historical Instance settings. See the [Version export format and REST endpoint](docs/version-export.md) and the [backup, recovery and exit runbook](docs/runbooks/backup-recovery-exit.md).

Use **Restore** or **Revert** on a Version row to prepare a private Change set. Review each optional Zone addition or removal before selecting it. Preview and Commit use the ordinary publication flow. The Audit log records the chosen action, source Version, head Version, selected Zone IDs, editor and Scopes. The publication entry carries the Commit description and ticket.

After the Audit log migration 011, migration 012 adds Version history operations. The separate migration `012b-history-retirement-guard` carries SELECT and INSERT grants on `object_operation` over to `internal_space_operation` and guards publication by older replicas, including installations already at 012. It checks that Previews read history operations, enabled Rule edits have current expiry dates, and untouched retired NSGs keep their facts. Provision SELECT and INSERT on both operation tables for new editor roles.

Migration 009 stores changed values in half-open intervals and retains the committed Change set operations. Schema 008 readers can read the compiled policy through the compatibility view. Alongside existing edit and Preview access, API and combined database roles need:

- Admin settings require SELECT, INSERT and UPDATE on `instance_settings`, SELECT on `instance_approval_event`, and UPDATE of `user_preferences.setup_hidden`. The API reads the Environment catalog and permission checks. To onboard an Environment, it needs INSERT on `environment`, UPDATE of `inventory`, `checked_at` and `next_check_at`, and INSERT and DELETE on `environment_member` and `permission_check`. To save Environment settings, it updates the naming patterns, `drift_poll_minutes`, `flush_connection`, `automatic_overwrite`, `hits_window_days` and `revision` in `environment`. Naming changes also mark the network observation incomplete and due for refresh.
- SELECT on `version_commit`, `version_fact`, `legacy_version_translation`, `version_translation`, `rule_base_version` and `instance_commit_policy`.
- INSERT on `version_commit`, `version_fact`, `rule_base_value`, `rule_base_version` and `instance_approval_event`.
- UPDATE on `end_version` in both interval tables and on `approval_level` in `instance_commit_policy`.

#### Rule expiry

The worker checks enabled Rules at midnight UTC and on startup. It records each notice once per tenant, Rule, expiry date and audience. Destination Zone audiences follow the Rule's destination Coverage. The window includes the fourteenth day and catches up until the expiry date. The worker prepares a Change set to disable an expired deny Rule and submits it after its Policy check. A deny finding holds Submit and records an Instance admin notice. Once every Affected Zone requires and has Approval, the worker commits through the normal publication pre-check. If any Zone has level none, an editor for all such Zones takes over and commits after the remaining Approvals. The expiry of an allow Rule keeps its automatic Tool path check.

Configure `NSGFW_TOOL_PATHS` identically on every API and worker replica with the complete JSON array of initiating flows to the Instance's dependencies. Each flow specifies an IPv4 or IPv6 source host or network-aligned CIDR, one destination IP address in the same IP family, the protocol and the destination port. Include the managed NSG ID for each endpoint filtered by a Zone and the pinned ASG IDs for hosts whose membership the policy checks. If the source decision depends on ASG membership, configure those source hosts individually. The following flow protects a DNS lookup.

```json
[
  {
    "source": { "address": "10.10.0.0/24" },
    "destination": { "address": "10.20.0.5", "managedNsgId": "dns-nsg" },
    "protocol": "udp",
    "port": 53
  }
]
```

An empty effective path list, unavailable pinned translation, uncertain verdict or newly denied flow holds the allow Rule and records a high-severity notice for its owner and Instance admins. The next sweep evaluates it again. `GET /api/instance/rule-expiry` shows Instance admins the durable notices and outstanding deny proposals, including their Change set IDs and proposed Rules. `GET /api/me/rule-expiry/proposals` lists the current deny proposals the caller can take over. After rejection or an unresolved Rebase conflict, takeover requires an admin of an Affected Zone. A proposal without Affected Zones requires Instance Editor access. A same-origin POST to `/api/instance/rule-expiry/{setId}/claim` checks the current Version and grants again before moving the proposal into the caller’s empty private workspace for ordinary Review and Commit. `GET /api/me/rule-expiry` returns only the authenticated recipient's notices. The API resolves recipient access from the active Session, fresh Entra group membership and inherited Role assignments. Audit entries record the first notices, holds, proposals, claims and successful expiry Commits in the same transaction as each change. Legacy owner IDs remain visible in the admin report for correction. Inbox presentation and external delivery consume these notices.

Migration 015 adds `rule_expiry_notice` and `rule_expiry_action`. Grant the worker SELECT and INSERT on both tables, INSERT on `user_preferences`, `change_set` and `rule_operation`, the Version publication privileges, SELECT on `access_scope` for proposal Audit, and SELECT on `zone_operation` and `internal_space_operation` for the deferred Commit checks. The API needs SELECT on the two expiry tables. Claiming a proposal also requires UPDATE on `change_set.owner_id`, `base_version` and `revision`, alongside the usual private workspace pointer privileges. The worker needs the same publication and Rebase grants as an API publisher, including row locking on `user_preferences`, updating private Change sets, archiving operations, and writing conflicts and Audit entries. From migration 018, the expiry publisher also reads the current Instance settings (`instance_settings.tenant_id` and `overrides`) and the Environment settings. If a worker omits a deployment field, its Version keeps the last recorded value for that field. During the rollout, drain pre-018 expiry workers and route Commits to updated API replicas before enabling the new publishers and Admin settings writes. Apply these grants before enabling the expiry worker. A pending deny proposal stays pinned to its source Rule interval until claim. Once an editor claims it, publications rebase it with their other private edits.

#### Zone Rules

Open a managed Zone from **Zones** to inspect its committed Managed NSG. The Rules tab lists inbound and outbound evaluation separately. Expand a default or posture band to see its NSG rules. Each user Rule retains its global Rule number and shows the generated names, priorities and matches on this Zone.

`GET /api/zones/{id}/rules` returns the same committed Version and priority-ordered directions, including Azure default rules, for a Viewer whose Scope includes the Zone. A Version without a recorded translation returns `directions: null`.

#### Zone onboarding

Under **Zones → Candidates**, select an eligible subnet without an associated NSG. Review the Zone name, Managed NSG name, target resource group and Egress posture. For a VNet with custom DNS, the form proposes an allow Rule to those servers on UDP and TCP port 53. **Add Zone to Change set** makes the Zone, Rule and supporting Objects available in the current draft. Review shows the pinned inventory facts, generated NSG rules and subnet association. Commit publishes the Zone for every editor.

On upgrade, apply the updated Instance Terraform module (or add `Microsoft.Network/applicationGateways/read` to the existing custom Reader role). The Tool identity uses it to verify the SKU for subnets with an Application Gateway. An unknown SKU blocks onboarding that subnet.

For a subnet with an existing NSG, the wide Import screen shows the original rules, sharing and proposed mappings. An exclusively attached NSG keeps its name and resource group. If another subnet or NIC uses it, the worker creates the Managed NSG before switching the subnet association in one write. Choose **Import Rules** or **Start empty**, and set **Preserve behaviour** for each Zone. Switching it off clears the three Inherited defaults.

Review compares the translated first-match policy with the retained snapshot and shows traffic changes with a witness. An unsupported selector leaves its legacy rule out of the staged mapping. Review requires the Author to explicitly accept each omission before Commit. The Change set and Audit log retain the Author and time. If a new observation changes the source policy, the commit bar refreshes untouched imported Rules automatically. For edited imported Rules, open Review and compare both policies and the edits. A Zone editor can choose **Re-import** to replace those Rules or **Keep snapshot** to retain the draft mapping. Both choices renew Preview against the latest source and clear earlier acknowledgments. Earlier revisions retain the evidence. A change of association or adoption eligibility requires a new onboarding proposal.

Migration 021 adds `zone_import_snapshot` with one immutable row per Change set and source NSG. Grant the API and combined database roles SELECT and INSERT on this table. Migration 021 copies existing Zone operation grants on upgrade.

Migration 010 schedules a fresh network observation for existing Environments. API and combined database roles need SELECT and INSERT on `zone_operation` and `zone_pin_revision`, INSERT on `deployed_state`, and their existing network observation permissions.

Migration 014 adds Rebase conflicts and an archive of superseded operations. API and combined roles need SELECT, INSERT and UPDATE on `rebase_conflict`, SELECT and INSERT on `superseded_operation`, DELETE on operation and Zone pin tables, and the draft write grants in `scripts/test-image.sh`. Each publication advances all open Change sets and queues a new revision-scoped Preview. The current operation tables are the effective input for Preview and Revert. The archive retains prior operations, their base Version and Authors. The conflict record retains the whole-entity or placement choice and its Author.

Migration 014 follows scoped access (013), Audit verification (013b) and ARM Deployment (013c). Automatic Rebase entries link the affected Change set, old and new Versions, open conflict count and Scopes. Resolution entries retain the Author, chosen alternative and conflict ID in the same transaction as the decision. The conflict and overlap endpoints require an Editor Role. Commit checks the current Session and grants against the affected Zones, including the parent Scope of a private candidate Zone.

During a rolling update, apply migration 014 and grant the API and combined roles UPDATE on `change_set.rebase_positions` before starting the new binaries. Route draft writes and Commits to the new replicas once they are ready. The database rejects a Commit from a preceding replica if it would leave an unresolved conflict or a draft on the old Version. The rebasing publisher releases the policy lock if an older transaction already holds a required author row. After four attempts it returns HTTP 503 with `Retry-After`. Repeating the same Commit request returns its receipt if either replica already published it.

The Rebase screen reads `GET /api/change-sets/current/conflicts`. Posting a choice to `/api/change-sets/current/conflicts/{id}` requires the Author's current edit token and revision. The editor checks retained placements against the resolved Rules and their Coverage. A later placement that reverses an earlier choice reopens that pair. When Restore and onboarding claim the same subnet under different draft IDs, the first Commit establishes the Zone ID and Azure binding. The second Author chooses the Zone name and settings for that binding. Private Rules and Address groups follow the published ID. The archive retains the original private ID and Author. The editor's `/api/change-sets/overlap` query returns a boolean for one target. Review compares each Zone’s stored approved NSG content with the rebased Preview under ADR 0007. The inbox in #79 can use the open conflicts on the Author's Change set as its source.

To exercise the upgrade to Tool paths, set `NSGFW_PREVIOUS_COMMIT_WORKER` to the absolute path of the built `apps/server/dist/commit-worker.js` from the preceding Rule expiry release. Run `pnpm exec vitest run --project db packages/db/test/rolling-publication.db.test.ts --maxWorkers=1` with a disposable PostgreSQL database. The two APIs use their own Preview and Commit workers. The checks cover migration 017 rejecting a publication without a Tool path receipt, the new Review of a pre-upgrade draft, Rebase of open drafts, and receipt replay.

The first Commit records the observed association in Deployed state for subsequent write plans. A changed inventory pin requires another Review. Commit requires an eligible candidate and a ready Preview of the current source. Before adoption, the worker checks the NSG and its subnet against pinned and observed facts. Before the subnet switch it reads the shared source policy and associations again. A changed baseline stops the write.

#### ARM Deployment

Migration 013c dispatches ARM Deployments in the Version publication transaction. The worker sweeps pending Environments at startup and every minute. Configure `flushConnection` in the Environment settings to reevaluate existing connections on whole-NSG updates. Its default is off. Each accepted write remains in flight until the worker confirms the target through ARM GET.

Migration 020 expires existing ARM leases and hands pending or in-flight writes to workers that understand the new Settle barriers. During a rolling upgrade, earlier workers leave ARM jobs for these replicas. It checkpoints ARM `Succeeded` separately from the confirmed resource readback. A write behind a Crossing flow waits for both the confirmed target and the Version's Settle time (10 seconds by default, 30 for private endpoint Zones). A replacement worker waits the full interval again before sending or resending. A superseding Version carries an active recovery deadline forward. A plain resource dependency can proceed as soon as the worker confirms its predecessor. When a write fails, dependent writes stay pending and independent writes continue. Migration 020b preserves legacy inherited waits during retries and stores cycle details separately from the Environment error and Audit log reason. For new API roles, grant SELECT(succeeded_at,due_at,retry_started_at,legacy_settle) on `arm_resource_write` alongside the Deployment read columns. The Deployment view shows the blocking resource, its error, visible Crossing flows and the earliest send time once the predecessor is confirmed.

Grant API roles UPDATE(flush_connection) on `environment`. Grant API and worker roles SELECT and INSERT(environment_id, version) on `arm_deployment`. Workers additionally need UPDATE on that table, SELECT, INSERT and UPDATE on `arm_resource_write` and `arm_write_budget`, SELECT on `nsgfw_instance`, and SELECT, INSERT, UPDATE and DELETE on `deployed_state`. Migration 013c narrows existing INSERT grants on `deployed_state` to the four original onboarding columns. For new API-only roles, grant INSERT(environment_id, kind, resource_id, value). The worker records resource write intents, confirmed readbacks and Deployment outcomes in the Audit log with the originating Change set and Commit ticket. Apply these grants with the migration before restarting workers.

Migration 032 adds cross-Environment write ordering. An unfinished Deployment keeps its Version when a Commit changes only a peer's target. The worker replans the ordering against the latest Version before admitting another write. A Deployment with only peer-blocked work shows `waiting` and releases its lease. A failed peer can be retried independently. On resume the worker waits the full Settle time pinned to the opener's Version.

Grant new worker and Deployment reader roles SELECT on `peer_write_confirmation`. The view exposes a target digest and confirmation time for resources in current Environment membership. The dispatcher handoff is the peer's confirmed `deployed_state` row, keyed by Environment and resource. A dispatcher that verifies a target in Azure records the engine value and `confirmed_at` together in one transaction. ARM records that checkpoint after readback. A submitted change or an unconfirmed target cannot release the waiting write. Migration 032 expires older leases and requires a peer-aware worker in addition to the existing Recovery gate.

An independent Drift Overwrite can take the released lease. Its readback refreshes the confirmation time while preserving the stored policy. Known Drift, an unfinished Handover, and an in-flight or uncertain write on the peer resource keep the opener waiting. For the 031 upgrade regression, set `NSGFW_031_ROOT` to an absolute checkout of 031 with the server and database packages built and run the “repairs independent Drift” cases in `apps/server/test/versions.db.test.ts` with a disposable PostgreSQL database.

The import worker uses the Environment lease from #71. Its confirmed swap, shared-source cleanup and write checkpoint commit together. After takeover it reads the target before sending another write.

Migration 017a grants existing Version publishers read access to the plan and status columns. For a new API role, grant SELECT(environment_id, version, id, position, resource_id, kind, status, error, attempts, confirmed_at, dependencies, scopes) on `arm_resource_write`.

Migration 017b carries existing Deployment dispatch and worker privileges forward to the Retry queue and leases. For new API roles, grant SELECT(last_error) on `arm_resource_write` and SELECT, INSERT on `arm_deployment_retry`. Workers need SELECT, DELETE on `arm_deployment_retry` and SELECT, INSERT, UPDATE on `arm_environment_lease`. Each worker renews its 45-second Environment lease every 15 seconds. A replacement checks outstanding writes against Azure before continuing. Combined roles need both API and worker grants. The Retry button requeues authorized failed or uncertain writes. A successful readback shows Confirmed and keeps the previous failure separately. Attempts count audited ARM sends, including rejected sends. The Detail view lists each visible resource and redacts out-of-scope prerequisites.

Open **Deployments** to filter the history by Environment and follow a Version into its ordered writes. The console reads persisted ARM results, including partially confirmed plans and worker errors. Each affected Environment on the Versions page links to that Deployment.

Authenticated reads use `GET /api/deployments/overview`, `GET /api/deployments` and `GET /api/deployments/:environmentId/:version`. The overview includes visible Environments with no Deployment. A grant below the Environment shows Deployments with a matching write, or a Zone affected by the committed plan or Version changes before writes are recorded. Counts include only visible writes. Prerequisite identities and Environment-wide errors follow the reader’s Scope. Version badges use the Deployment’s confirmed outcome.

In **Deployments > Drift**, an editor can confirm one resource for Overwrite or prepare a private Adopt Change set for a supported NSG rule difference. Overwrite uses the last confirmed checkpoint and checks the current provider values and ETag before dispatch. Deployment history records **Overwrite** with its own actor, timestamp, resource and write status. Adopt uses the regular Review, Preview and Handover. In Recovery mode, an InstanceAdmin can confirm a single Overwrite once the Recovery check has completed.

#### Drift runtime grants

Migration 026 creates the Drift tables and the migrate role provisions their queues. Migration 028 adds Security layer observations. After migration, apply [the Drift runtime grants](scripts/grant-drift-runtime.sql) as the schema owner to each effective serving role before restarting. Use the actual database login or the role selected by the connection as `runtime_role`. An API-only role gets SELECT. A worker or combined role needs the existing Deployment checkpoint privileges and Drift write grants. Apply the script on fresh installs and upgrades.

The Zone Rules API returns independent AVNM and NIC observations under `securityLayers`. Each Drift poll and Full Reconcile verifies Environment membership and reads effective VNet rules and Subnet topology from ARM. NIC coverage requires an explicit Subnet IP configuration list and matching NIC readbacks, including VM scale set NICs and NICs referenced by Private Endpoints. Where a NIC response contains only IP configuration references, the worker follows the ARM IP configuration pages. This fallback requires `Microsoft.Network/networkInterfaces/ipConfigurations/read` or the corresponding `Microsoft.Compute/virtualMachineScaleSets/virtualMachines/networkInterfaces/ipConfigurations/read` action. A denied layer read leaves the other layer available when its operations succeed. The inventory Reader role still gates ARG Drift.

Each layer reports when it was attempted and when it last completed. Only a complete layer returns rule facts. `avnmApplicability` reports `applies`, `exempt` or `unknown` for the current Subnet, with its own observation time. Platform links and verified Application Gateway isolation determine Subnet exceptions. Mixed Private Endpoint traffic and missing evidence leave applicability unknown.

Migration 030 adds the Overwrite queue. The API can submit a resource-specific Overwrite. Only the ARM worker consumes the request and records provider readback.

```sh
psql -v runtime_role=nsgfw_api -f scripts/grant-drift-runtime.sql
psql -v runtime_role=nsgfw_runtime -v drift_worker=true -f scripts/grant-drift-runtime.sql
```

The worker compares ARM GETs with the last confirmed resource checkpoint. For a legacy subnet checkpoint, the expected NSG is the stored association. For a legacy NSG, the detector uses the same compiled rule conversion as Deployment verification.

#### Tool paths and no self-lockout

**Admin → Instance → Manage Tool paths** shows the deployment flows and own subnet IDs read-only. An admin at Instance Scope, including a delegated admin, can add, edit or remove additional flows immediately. The REST resource is `/api/instance/tool-paths`. PUT accepts the last read `revision` and the complete `additions` list. A competing edit returns HTTP 409. The audit log records each change and its actor.

**Review** shows each visible flow and its verdict in the base and candidate Versions. Scoped reads omit flows that reference inaccessible NSGs or overlap a hidden Zone without an explicit NSG binding. Commit and Rule expiry evaluate every configured flow. Both use the pinned NSGs and Zone geometry. If either verdict cannot be established, or no paths are configured, publication waits for corrected settings or inventory.

For a source CIDR, Review compares the same source intervals across both Versions. A mixed verdict means some addresses are allowed and others denied. A partial closure includes an example source that changed from allow to deny. A policy requiring more than 256 source intervals per path is unverifiable.

An allow-to-deny change needs the committer to confirm the listed flows and give a reason. The REST Commit includes `toolPathConfirmation` with the Preview's `reviewKey` and a nonblank `reason`. A changed Revision or path configuration requires a fresh Preview. Confirmation requires Editor access to every affected Zone at Commit. The hash-chained audit entry ties the reason to the Version, Revision, affected Scopes and flow verdicts. An exact Commit retry returns the published Version.

The current `NSGFW_TOOL_SUBNET_IDS` configuration and the exclusions in the latest complete observation both apply at Zone proposal, staging and Commit. The same exclusions apply when Restore or Revert reinstates a historical Zone. Retiring a Zone keeps the NSG associated with its subnet, so the Tool path check includes the retained NSG before and after Commit.

**Release order.** Apply Zone onboarding (#68, 010), Audit (#65, 011), Version history (#80, 012 and 012b), scoped access (#84, 013), Audit verification (#86, 013b), ARM deployment (#69, 013c), Rebase (#82, 014), Rule expiry (#81, 015), Session freshness and bearer access (#85/#87, 015a through 015c), and retired Zone access (#75, 016 and 016b) before Tool paths (#98, 017). Migration 017 adds `admin_tool_paths` and a Tool path review receipt on `version_commit`. API and combined roles need SELECT, INSERT and UPDATE on the settings table. Dedicated workers need SELECT and their existing publication and audit grants. Migration 017 rejects new Versions from older writers that omit the review receipt. Upgrade API and worker replicas together and use the same deployment configuration on each. Existing Versions and immutable Previews remain readable. The next Commit of a pre-upgrade draft requests a fresh Preview. Reapply the audit and bearer runtime grants before switching replicas.

To verify a released image, install this revision's frozen pnpm dependencies, then run `bash scripts/test-tool-path-image.sh IMAGE`. Use the released digest for `IMAGE`. Supply the preceding #85/#87 image as a second argument to start from its migration ledger and verify that the upgrade appends only 017. The EN/DE Chromium flow uses the packaged server and console, a non-owner API login against PostgreSQL and a local identity provider. All three containers share an isolated loopback interface. The fixture requires `postgres:17-alpine` and the Playwright image matching the lockfile.

## ASG member adoption

The inventory poll adopts ASG member changes as ADR 0006 describes. A member of a Managed ASG object that Azure deleted leaves the object without Approval, at every Approval level. Resource Graph can omit an existing network interface, so a missing row is not enough: the poll also reads the network interface or private endpoint with an ARM GET under the shared read budget. Only a 404 counts as deleted. A 200, 403, 5xx, a timeout or an exhausted budget keeps the member, and the poll proposes nothing for it. The same proof lets a Deployment record the leave of a deleted interface without writing it. A changed member IP is adopted on the NSGs that carry the member through the IP fallback, also without Approval.

**Adopt member changes automatically** on a Managed or External ASG object also adopts new members without Approval. Without the switch, only changes that close traffic go ahead without Approval. Switching it counts as a change in every Zone that holds the object's members.

An editor can adopt an existing ASG in place with `adoptAsgId` on a Managed ASG object. Its IPv4 members become the object's members. An ASG with a private endpoint, an IPv6 IP configuration, no members, a member the tool cannot manage or another instance's marker is refused with HTTP 422 `asgPrivateEndpoint`, `asgIpv6Configuration`, `asgWithoutMembers`, `asgMemberUnsupported` or `asgTagged`. At Commit, the ASG and its current IPv4 members count as Deployed in an ARM Environment. The first Deployment writes the `nsgfw-managed-by` marker onto the existing ASG, keeping its other tags, and joins or leaves only the members that changed.

An automatic Adopt that hangs, for example on a Tool path hold, missing ASG Writer evidence or a failing publication, holds up the Environment's other inventory changes for at most 1 hour. After that, or once the inbox escalates it, the next poll proposes the other changes as an Adopt that waits for Approval. Both stay open and either can be published.

Migration 046 leaves automatic adoption off. A previous replica parses every Object strictly and fails on one that adopts member changes. Until the switch is on, setting **Adopt member changes automatically** and adoption in place return HTTP 409 `asgAutoAdoptDisabled`, and the Object editor says so. Deleted members and changed member IPs are adopted regardless. Once every API, worker and combined replica runs this version and earlier requests have drained, the migration owner enables it with `UPDATE instance_commit_policy SET asg_auto_adopt_enabled = true WHERE singleton`. After the first object uses it, keep every replica on this version or later.

## Terraform Environments on GitHub

Configure the same GitHub App on API and worker replicas with `NSGFW_GITHUB_APP_ID` and `NSGFW_GITHUB_APP_KEY_SECRET`. The second value is the HTTPS Key Vault secret URI. The Instance Tool identity reads the private key from that secret and uses it to request short-lived, repository-scoped GitHub App installation tokens. Grant the Tool identity Key Vault Secrets User on the vault. Install the App on the deployment repositories with Contents and Pull requests write access and Checks and Metadata read access. Keep the App out of the bypass list for branch protection and rulesets.

In **Admin → Environments**, select **Terraform** and enter the GitHub owner, repository and base branch. Use `.` for a single root at the repository root or a path such as `roots/{subscriptionId}` for one root per subscription. A multi-subscription or management-group Environment requires the subscription placeholder. Configure Azure Reader for the Environment. The onboarding check reports whether GitHub allows auto-merge. The Environment's **Merge pull requests automatically** switch defaults to off. A clean pull request can merge immediately through GitHub with its expected head SHA and a repository-enabled merge method. For a pull request waiting on branch requirements, the App requests GitHub auto-merge with that same expected head when the repository supports it. With auto-merge unavailable, the protected pull request stays open for a manual merge. GitHub enforces its branch rules on both paths.

Environment admins can edit Terraform settings in the Environment details. Repository, base branch, and root path changes require the existing bootstrap and Deployment pull requests to finish first. Prepare the destination Terraform roots and state before changing those settings.

The worker checks current verified Subscription Membership and bootstrap completion for the whole root before publication. It reads every tracked resource in the root after Git object preparation, immediately before creating a branch or pull request. Drift or incomplete readback blocks publication. Retry and branch resume repeat the check. Azure and GitHub are separate services. These checks cannot cover changes after the last Azure read, including changes before deferred GitHub auto-merge or Terraform apply. Automatic Commits publish their Versions immediately. Their Terraform pull requests can start at most one Deployment per Environment every 30 minutes. A proven close-only automatic Commit starts immediately.

After upgrade, the worker cancels auto-merge and closes an open bootstrap pull request from 040 or 040b whose recorded receipt lacks its root scope. It waits for GitHub to confirm a terminal state, then bootstraps the currently verified roots. A pull request that merges before GitHub can close it remains visible and its unknown root scope cannot qualify as bootstrap completion.

The worker records the bootstrap target and exact files before sending GitHub requests. Restart resumes that target. Newly verified subscriptions get a bootstrap for their own roots before deployment there. The bootstrap pull request adds the default HCL and an empty Data contract to new roots. The repository pipeline runs Terraform and owns its state and credentials. Deployment pull requests update only `nsgfw.contract.json` in the roots touched by the step. The Deployment view links to each pull request for Environment-wide readers. Opening or merging a pull request leaves the write unconfirmed until Azure observation.

For the stage watcher in #111, migration 040 persists the immutable contract files, expected GitHub head, merge timestamp, and ordered write IDs in `terraform_stage`. The worker leaves a merged stage active. After Azure matches the intended target, the watcher must checkpoint Deployed state and confirm the corresponding writes in the same transaction that marks the stage `observed`. The stage remains a barrier to both a later step and a newer Deployment while observation is in progress. The reader for #113 uses `RepositoryReader.listFiles` and `readFile` in `@nsgfw/git` with the Environment's owner, repository name and base branch.

## Checks

```sh
pnpm lint
pnpm format:check
pnpm run licenses
pnpm test:unit
```

For `pnpm test:db`, set `DATABASE_URL` to a disposable local PostgreSQL database. For `pnpm test:e2e`, use a separate disposable database, run `pnpm exec playwright install chromium`, and build the workspace first. The Playwright suite starts the built server. CI also starts each role from the built image and publishes the tested image to GHCR on a successful main build.

The [nightly Azure setup](docs/runbooks/nightly-azure.md) describes the dedicated subscription, federated principal, protected GitHub Environment and NSG lifecycle test.
