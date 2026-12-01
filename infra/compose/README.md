# Install nsgfw on-premises

Use an amd64 Linux Docker host with Docker Compose v2 or later, OpenSSL and a
filesystem that supports Unix permissions and ACLs. Download and extract the
`nsgfw-installation` archive from the successful Main publication for the
release. Run the commands from its `infra/compose` directory. Its
`.env.example` contains the image digest paired with the packaged SQL grants.
For a source checkout, use the same commit as the archive and copy the
archive's `.env.example` into the Compose directory.
The example uses the published nsgfw image, PostgreSQL 17 and Caddy. Only the
HTTPS proxy publishes a host port. By default it listens on loopback.

Compose limits the separate Deployment Worker to 2 vCPU and 4 GiB of RAM.
The full-estate sizing run confirmed 201 NSG writes at these limits. Allow
additional host capacity for the API, PostgreSQL and the proxy. [Worker sizing and measurement](../../docs/performance/worker-sizing.md)

Compose limits the API to 4 vCPU and 8 GiB. It then starts four Preview worker
threads, each holding about 350 MiB once loaded. A Full Estate wave of 20
Editors peaked at 3.4 GiB and reached a Preview p95 of 3.8 s at this limit,
above the 2 s target. To change the thread count, change `cpus` or add
`NSGFW_PREVIEW_WORKERS` to `api`, and keep the memory limit in step. [Preview slot measurement](../../docs/performance/preview-slots-29cb5350/README.md)

The Preview debounce, the Rule write admission and the database pool size are
optional. Without them `api` uses 150 ms, four Rule writes and ten
connections, the values the
[issue 212 measurement](../../docs/performance/preview-target-212/README.md)
chose. Add `NSGFW_PREVIEW_DEBOUNCE_MS`, `NSGFW_RULE_WRITE_LIMIT` or
`NSGFW_DATABASE_POOL_SIZE` to `api` to change them, and keep the total of all
pools below the 100 connections the Compose PostgreSQL allows. The
[main README](../../README.md#change-set-preview) describes them.

## Register the Tool identity

Create one single-tenant Microsoft Entra app registration and use its service
principal for sign-in, Microsoft Graph and Azure access
([ADR 0013](../../docs/adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md)).
Configure the Web redirect URI as `<PUBLIC_ORIGIN>/auth/callback`, request
`auth_time` as an optional ID-token claim and define and assign the
`InstanceAdmin` user app role to the bootstrap operator. Leave assignment
required off. Grant admin consent for the Graph application permissions
`User.ReadBasic.All`, `GroupMember.Read.All` and `Application.Read.All`.
The shipped [identity configuration](../installation/identity.tf) shows these
settings and the `access_as_user` scope for delegated API clients.

Upload the public Tool certificate to that registration. Give its service
principal the Azure permissions for the intended Environment and Zone scopes
using the [environment-access module](../environment-access) and the
[operator grants model](../../docs/adr/0014-operator-grants-azure-roles-tool-verifies.md).
Use the application (client) ID in Compose and the service principal's object ID
for Azure role assignments. Allow outbound connections to the tenant's identity,
Graph and Azure endpoints needed by the features you configure.

## Prepare files and start

Copy `.env.example` to `.env`. Fill in the tenant and client IDs, access
contact, externally reachable HTTPS origin and local bind address and port.
Set `NSGFW_SECRETS_DIR` to an absolute path outside the checkout. A non-default
public port belongs in `PUBLIC_ORIGIN` and in the Entra redirect URI. Set
`NSGFW_TOOL_PATHS` to the JSON array of Tool path flows and
`NSGFW_TOOL_SUBNET_IDS` to comma-separated Azure subnet IDs as applicable.
See [Tool paths](https://github.com/mfgAkilae/nsgfw/blob/main/docs/design/architecture.md#no-self-lockout).

Create the directory layout below. Use a server certificate whose SAN is
`DNS:db` for PostgreSQL and put its issuing CA bundle in `db-ca.crt`.
Use a certificate for the public hostname and include its chain in `web.crt`.
Provision the public Tool certificate and its matching private key as a PEM
bundle at `tool.pem`. Keep the durable key in your secret manager and mount
the runtime bundle from a protected memory-backed directory or encrypted
volume. The application must be able to read the bundle without a passphrase.

```text
NSGFW_SECRETS_DIR/
  db-ca.crt
  db-tls/db.crt
  db-tls/db.key
  web-tls/web.crt
  web-tls/web.key
  tool-identity/tool.pem
  admin-password
  owner-password
  api-password
  runtime-password
```

Generate each database password as a separate lowercase hex string using
`openssl rand -hex 32` redirected directly to its file under `umask 077`.
Grant the PostgreSQL image user (UID 70 in the example) read access to the
password files for initialization. Grant the application user (UID 1000)
read access to `owner-password`, `api-password` and `runtime-password`.
For a rootful Docker install, grant access to additional numeric users with
`setfacl -m u:70:r FILE` or `setfacl -m u:1000:r FILE` as appropriate. Keep
`db.key` at mode 0600 owned by UID 70, with directory traversal for UID 70.
Give UID 1000 traverse access to `tool-identity` and read access to `tool.pem`.
Keep private keys and passwords readable only by their operators and intended
container users. Caddy serves using the mounted web key. The example uses the
bundled PostgreSQL service and file-backed SCRAM passwords. It assembles the
application's PostgreSQL URL inside each container from its mounted file.
The database requires TLS for TCP logins and clients verify the CA and hostname.

```sh
docker compose up -d --wait --wait-timeout 120
docker compose ps -a
```

PostgreSQL initializes the three application logins on an empty volume.
`migrate` runs as the schema owner, then `grants` applies and checks the
release's serving grants. Each job must exit 0. API and worker use separate
non-owner logins and probe the private readiness port. Open the configured
origin, sign in as the bootstrap operator and check Health for database jobs
and the Tool certificate. The proxy sets forwarding headers and terminates
TLS. The published app and worker must be able to obtain a Tool token and read
Resource Graph during their startup Recovery check.

To rotate the identity certificate, upload the new public certificate to the
same app registration and atomically replace `tool-identity/tool.pem` with the
matching bundle, preserving its permissions. The directory mount lets the
containers see the replacement at the same path. Confirm sign-in and the
certificate status in Health before removing the old Entra certificate.

For a normal restart, run `docker compose down` followed by the same `up`
command. Keep the data volume and the existing password files. Changing the
password files alone does not rotate existing PostgreSQL logins. For an upgrade,
take a database backup and stop the stack. Extract the new archive, transfer
the installation settings to its `.env`, keep its packaged `NSGFW_IMAGE`
and use the same Compose project name so the new stack finds the existing
volume. Compose re-runs migration and grants against the retained volume.

## Manual validation

On 2026-11-29, ran this Compose example on Linux amd64 with Compose v5.7.1,
PostgreSQL 17.12 and the published 034 index
`sha256:516527ef767b4cab073ef6f0a64547c0fc65a9c5f17581b3859eed38c3055ef8`.
An override added an isolated TLS fixture for Entra, Graph and ARM using fake
IDs and disposable certificates. It pointed the API and worker at the fixture
via private Docker DNS and trusted the fixture CA. The delivered services,
entrypoints and grant files were used as shown above.

- On an empty volume, migration and grants exited 0. PostgreSQL, API and one
  worker became healthy. The console returned HTTP 200 over TLS.
- The fixture verified client assertions against the mounted Tool certificate
  for client-credentials and authorization-code exchanges and received
  authenticated ARM Resource Graph queries. An InstanceAdmin signed in
  through the proxy, read certificate and job Health, updated preferences and
  created and edited a draft Change set through the authenticated API.
- After `down` and `up` with the same volume, migration and grants exited 0
  again. The Instance ID, latest migration, preferences and draft persisted.
  PostgreSQL reported TLS for both serving logins. SQL checks confirmed
  append-only audit access and the API/worker Drift write boundary.
- Removing the mounted PEM made certificate Health report `unavailable` and
  sign-in return 503. Restoring the file returned Health to `valid` and
  sign-in could start again without a restart.

The exercise used local providers throughout. Live Entra and Azure permissions,
Azure resource writes, and GitHub integration were outside this exercise.
Azure installation acceptance is tracked separately in
[#103](https://github.com/mfgAkilae/nsgfw/issues/103).
