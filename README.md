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

The migrate role provisions the `pgboss` schema and the permission-check schedule. Give the worker role USAGE on that schema, DML on its tables and USAGE on its sequences. The runtime role also needs DML on `environment`, `environment_member` and `permission_check`. The worker checks for overdue work on startup and every minute. Results are due for renewal after 24 hours. If current membership cannot be established or two scopes overlap, the worker records the failure and retains the previous reservations.

The Azure adapter reads each management group with its direct children and traverses nested groups. This uses the Reader's existing management group action. Each permission page is consumed before the adapter reports missing grants. The Azure team's subscription example uses the scope-relative ARM Permissions operation. Microsoft's generated REST reference lists resource and resource-group overloads. The management-group permission check uses the published management-group scope syntax and still requires confirmation in the dedicated Azure integration gate. A failed or incomplete response leaves the scope unverified. Flow Reader and ASG Writer apply when a workspace or tool-written ASG membership is configured. [Management Groups – Get](https://learn.microsoft.com/en-us/rest/api/managementgroups/management-groups/get?view=rest-managementgroups-2020-05-01) · [Azure's scope-relative permissions check](https://github.com/Azure/osdu-spi-stack/blob/03121ac534b4f218fa7d8e9912e86c786e517e73/docs/decisions/035-deployer-permission-model.md) · [Permissions REST API](https://learn.microsoft.com/en-us/rest/api/authorization/permissions?view=rest-authorization-2022-04-01) · [Management group scopes](https://learn.microsoft.com/en-us/azure/governance/management-groups/manage#reference-management-groups-from-other-resource-providers)

## Checks

```sh
pnpm lint
pnpm format:check
pnpm run licenses
pnpm test:unit
```

For `pnpm test:db`, set `DATABASE_URL` to a disposable local PostgreSQL database. For `pnpm test:e2e`, use a separate disposable database, run `pnpm exec playwright install chromium`, and build the workspace first. The Playwright suite starts the built server. CI also starts each role from the built image and publishes the tested image to GHCR on a successful main build.
