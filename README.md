# nsgfw

nsgfw is a firewall console for Azure Network Security Groups. The [architecture](docs/design/architecture.md) describes the product and its package boundaries. The [implementation backlog](https://github.com/mfgAkilae/nsgfw/issues/48) tracks its delivery.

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

### Console sign-in

Configure the following environment settings on the API process. Register the exact `PUBLIC_ORIGIN/auth/callback` URL as a **Web** redirect URI in the single-tenant Entra app registration. Define the `InstanceAdmin` app role and assign it to the administrators who need access to the console.

| Setting                                 | Value                                                                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUBLIC_ORIGIN`                         | The HTTPS origin where users open the console.                                                                                                                           |
| `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID` | The tenant and application (client) IDs of the app registration.                                                                                                         |
| `ACCESS_CONTACT`                        | The access contact shown to signed-in users without a Role.                                                                                                              |
| `ENTRA_CERTIFICATE_PATH`                | For certificate authentication, the path to the read-only mounted PEM containing the certificate and private key. Register its public certificate with Entra.            |
| `ENTRA_MANAGED_IDENTITY_CLIENT_ID`      | For managed identity authentication in Azure, the client ID of the user-assigned managed identity configured as a federated identity credential of the app registration. |

Choose one credential method. With sign-in unconfigured, the console shows its signed-out screen. After sign-in, the browser holds an HTTP-only Session cookie. Theme and language preferences are stored per user in PostgreSQL. See the [identity decision](docs/adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md) for the identity setup.

### Environment onboarding

Open **Admin → Environments** as an `InstanceAdmin`. Choose a management group ID or enter subscription IDs. Check Azure access, set the Managed NSG and resource group patterns, then save. Saving repeats the check against current membership. A verified Reader is required. Missing Writer actions appear beside the subscription where they are needed. The Environment keeps its ARM Deployment mode.

The API exposes `GET /api/environments`, `POST /api/environments/check` and `POST /api/environments`. Both POSTs take the same settings and require a same-origin admin Session. The check endpoint returns a report without saving. Each role and scope lists confirmed missing actions and actions that could not be verified. Onboarding returns 422 for an unsuccessful Reader or inventory check, 409 for overlapping or concurrently changed scopes and 503 when an existing management group's membership cannot be established.

Configure the Tool identity on both the API and worker processes with the Entra identity settings above. The worker does not need the browser origin or access contact. In Azure the user-assigned managed identity requests its own ARM token. On-premises the service principal uses the mounted certificate. Each subscription must belong to the configured tenant.

The worker checks for overdue work on startup and every minute. Results are due for renewal after 24 hours. If current membership cannot be established or two scopes overlap, the worker records the failure and retains the previous reservations.

The Azure adapter reads each management group with its direct children and traverses nested groups. This uses the Reader's existing management group action. Each permission page is consumed before the adapter reports missing grants. The Azure team's subscription example uses the scope-relative ARM Permissions operation. Microsoft's generated REST reference lists resource and resource-group overloads. The management-group permission check uses the published management-group scope syntax and still requires confirmation in the dedicated Azure integration gate. A failed or incomplete response leaves the scope unverified. Flow Reader and ASG Writer apply when a workspace or tool-written ASG membership is configured. [Management Groups – Get](https://learn.microsoft.com/en-us/rest/api/managementgroups/management-groups/get?view=rest-managementgroups-2020-05-01) · [Azure's scope-relative permissions check](https://github.com/Azure/osdu-spi-stack/blob/03121ac534b4f218fa7d8e9912e86c786e517e73/docs/decisions/035-deployer-permission-model.md) · [Permissions REST API](https://learn.microsoft.com/en-us/rest/api/authorization/permissions?view=rest-authorization-2022-04-01) · [Management group scopes](https://learn.microsoft.com/en-us/azure/governance/management-groups/manage#reference-management-groups-from-other-resource-providers)

#### PostgreSQL worker grants

Run `--role migrate` as the schema owner. It provisions the permission and inventory sweep queues (every minute), the per-Environment inventory queue, the regional service-tag queue (midnight UTC) and the pg-boss compatibility queue. On startup the worker checks for overdue work. The service-tag job discovers VNet regions across Environment subscriptions and replaces each regional snapshot after all ARM pages have been read. After migration, use the owner's psql connection to apply the [worker grants](scripts/grant-pgboss-runtime.sql) to the non-owner database role used by `worker` and `all`. An independent API-only login needs no queue grants. Serving roles also read `kysely_migration`, and the worker needs DML on `environment`, `environment_member`, `permission_check` and `service_tag_catalog`. The API reads the service-tag catalog. Both API and worker need SELECT, INSERT and UPDATE on `azure_read_budget` for shared read throttling. The worker needs SELECT, INSERT and UPDATE on `network_observation`. The API reads observations and may update `complete` and `next_read_at` when Environment membership changes.

The first inventory read becomes due when an Environment is saved. The worker verifies Reader access on every member subscription, checks the membership of management-group Environments and requires a subscription row for each requested scope. It follows every Resource Graph page before publishing a complete snapshot. Successful reads become due after 24 hours. Incomplete reads preserve the last complete snapshot and become due again after five minutes. Set `NSGFW_TOOL_SUBNET_IDS` to the comma-separated ARM IDs of the subnets hosting this Instance. The Zones overview shows those subnets and their exclusion reason. Observations are independent of the inventory pinned by a committed Version.

```sh
psql -v runtime_role=nsgfw_runtime -f scripts/grant-pgboss-runtime.sql
```

The script replaces earlier direct queue grants in one transaction. Check effective privileges with the [PostgreSQL 17 assertions](scripts/test-pgboss-runtime.sql) on the worker connection. Remove broader inherited or public grants at their source. The owner retains queue definitions, the schema version and the background migration commands in `bam`. Workers can advance cron, flow and monitor timestamps on the version row, update schedule cursors and queue counts, and process jobs. The pg-boss 12.40.0 startup patch reads the compatibility queue when migrations are disabled. Index rebuilds run under owner control.

Recheck the grants and the image test with each pg-boss upgrade or partition change. All three current queues use `job_common`. pg-boss addresses it directly for fetch, retry and cleanup, and uses the partitioned parent `job` for scheduled inserts and dependency resolution. The script stops before replacing grants if it finds a dedicated job partition. Review the partition's runtime operations and add its explicit grants and assertions before rollout. Preserve the startup patch until the pinned scheduler supports a pre-provisioned queue. When upgrading from the previous grants, replace workers that still call `create_queue` at startup before withdrawing their access.

#### Change set Preview

Each Rule or Object edit updates its author's Preview request in the same PostgreSQL transaction. After 500 ms without another edit, a worker thread in `api` or `all` replays the revision against its base Version. The commit bar reads counts from `GET /api/change-sets/current/preview`. Review reads the cached edits, resource changes and ordered writes from `GET /api/change-sets/{id}/previews/{revision}`. Both routes use the signed-in author's Session. A newer edit cancels an active computation. The completed artifact stays available to its author after Discard.

Migration 008 adds the Preview cache, Version translation snapshots and resource-level Deployed state. Before accepting edits after migration, grant the API database roles SELECT, INSERT, UPDATE and DELETE on `preview_request`, SELECT and INSERT on `change_set_preview`, and SELECT on `version_translation` and `deployed_state`, alongside their existing access to Change sets, Versions, Environments and network observations. A PostgreSQL trigger schedules edits from older API replicas during a rolling upgrade. The write plan uses the stored Deployed state. Missing subnet or attached NSG state blocks the Preview and identifies the missing resource in Review.

#### Commits and Versions

An InstanceAdmin can change the Instance Approval level under Admin. It starts at **Four-eyes**. Select **None** to enable direct Commit for the bootstrap InstanceAdmin, who holds the editor Role across the Instance. The Approver and Four-eyes levels require the Approval workflow.

Once a draft has a ready Preview, choose **Commit**, enter a description and optionally a ticket. **Versions** records the author, time, reason and engine version. Select two Versions to compare their Rule base, generated NSG rules, pinned inventory and non-secret Instance settings. Publication rebases every open Change set. When edits conflict, its Author opens **Resolve conflicts**, chooses a whole entity or a Rule position, and reviews the new Preview before Commit. Repeating the same successful request returns the published Version. The Version records the target policy. Deployed state advances after resource writes.

Migration 009 stores changed values in half-open intervals and retains the committed Change set operations. Schema 008 readers can read the compiled policy through the compatibility view. Alongside existing edit and Preview access, API and combined database roles need:

- SELECT on `version_commit`, `version_fact`, `legacy_version_translation`, `version_translation`, `rule_base_version` and `instance_commit_policy`.
- INSERT on `version_commit`, `version_fact`, `rule_base_value`, `rule_base_version` and `instance_approval_event`.
- UPDATE on `end_version` in both interval tables and on `approval_level` in `instance_commit_policy`.

#### Zone onboarding

Under **Zones → Candidates**, select an eligible subnet without an associated NSG. Review the Zone name, Managed NSG name, target resource group and Egress posture. For a VNet with custom DNS, the form proposes an allow Rule to those servers on UDP and TCP port 53. **Add Zone to Change set** makes the Zone, Rule and supporting Objects available in the current draft. Review shows the pinned inventory facts, generated NSG rules and subnet association. Commit publishes the Zone for every editor.

Migration 010 schedules a fresh network observation for existing Environments. API and combined database roles need SELECT and INSERT on `zone_operation` and `zone_pin_revision`, INSERT on `deployed_state`, and their existing network observation permissions.

Migration 014 adds Rebase conflicts and an archive of superseded operations. API and combined roles need SELECT, INSERT and UPDATE on `rebase_conflict`, INSERT on `superseded_operation`, DELETE on operation and Zone pin tables, and the draft write grants in `scripts/test-image.sh`. Each publication advances all open Change sets and queues a new revision-scoped Preview. The current operation tables are the effective input for Preview and Revert. The archive retains prior operations, their base Version and Authors. The conflict record retains the whole-entity or placement choice and its Author.

During a rolling update, apply migration 014 and grant the API and combined roles UPDATE on `change_set.rebase_positions` before starting the new binaries. Route draft writes and Commits to the new replicas once they are ready. The database rejects a Commit from a preceding replica if it would leave an unresolved conflict or a draft on the old Version. The rebasing publisher releases the policy lock if an older transaction already holds a required author row. After four attempts it returns HTTP 503 with `Retry-After`. Repeating the same Commit request returns its receipt if either replica already published it.

The Rebase screen reads `GET /api/change-sets/current/conflicts`. Posting a choice to `/api/change-sets/current/conflicts/{id}` requires the Author's current edit token and revision. The editor checks retained placements against the resolved Rules and their Coverage. A later placement that reverses an earlier choice reopens that pair. When Restore and onboarding claim the same subnet under different draft IDs, the first Commit establishes the Zone ID and Azure binding. The second Author chooses the Zone name and settings for that binding. Private Rules and Address groups follow the published ID. The archive retains the original private ID and Author. The editor's `/api/change-sets/overlap` query returns a boolean for one target. The Approvals workflow in #105 can compare each Zone's stored approved Preview with the new revision under ADR 0007. The inbox in #79 can use the open conflicts on the Author's Change set as its source.

To test a rolling update locally, set `NSGFW_PREVIOUS_COMMIT_WORKER` to the absolute path of the built `apps/server/dist/commit-worker.js` from the preceding release. Run `pnpm exec vitest run --project db packages/db/test/rolling-publication.db.test.ts --maxWorkers=1` with a disposable PostgreSQL database. The checks use real policy and author locks and verify the receipt from both binaries.

The first Commit records the empty association in Deployed state for subsequent write plans. A changed pin requires another Review. Commit stops if the candidate disappears or gains an NSG.

## Checks

```sh
pnpm lint
pnpm format:check
pnpm run licenses
pnpm test:unit
```

For `pnpm test:db`, set `DATABASE_URL` to a disposable local PostgreSQL database. For `pnpm test:e2e`, use a separate disposable database, run `pnpm exec playwright install chromium`, and build the workspace first. The Playwright suite starts the built server. CI also starts each role from the built image and publishes the tested image to GHCR on a successful main build.
