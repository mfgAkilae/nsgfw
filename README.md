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

## Checks

```sh
pnpm lint
pnpm format:check
pnpm run licenses
pnpm test:unit
```

For `pnpm test:db`, set `DATABASE_URL` to a disposable local PostgreSQL database. For `pnpm test:e2e`, use a separate disposable database, run `pnpm exec playwright install chromium`, and build the workspace first. The Playwright suite starts the built server. CI also starts each role from the built image and publishes the tested image to GHCR on a successful main build.
