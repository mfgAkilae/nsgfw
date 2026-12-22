# Install nsgfw on-premises with Docker Compose

This guide installs one nsgfw Instance on a single Linux host. You get the
console behind an HTTPS proxy, a separate Deployment Worker and PostgreSQL 17
with TLS. Two one-shot jobs prepare the database before the app starts. Only
the proxy publishes a host port, on loopback by default.

```mermaid
flowchart LR
  browser([Browser]) -->|HTTPS| proxy[proxy<br>Caddy]
  proxy --> api[api<br>console and API]
  api --> db[(db<br>PostgreSQL 17)]
  worker[worker<br>Deployment Worker] --> db
  migrate[[migrate<br>one-shot]] -.-> db
  grants[[grants<br>one-shot]] -.-> db
  api & worker -->|Tool identity| cloud([Entra, Graph, Azure])
```

Compose starts the services in this order: `db` becomes healthy, `migrate`
applies the schema as the owner and exits 0, `grants` applies and checks the
serving grants and exits 0, then `api` and `worker` start. `proxy` waits for a
healthy `api`.

## Before you start

- [ ] An amd64 Linux host with rootful Docker Engine and Docker Compose v2 or
      later. See [Sizing](#sizing-and-tuning) for CPU and memory.
- [ ] `openssl`, `setfacl` (package `acl`) and the [GitHub CLI](https://cli.github.com/)
      signed in with `gh auth login`.
- [ ] A filesystem for the secrets directory that supports Unix permissions
      and ACLs, for example ext4 or XFS.
- [ ] A DNS name for the console and a web server certificate for it from your
      own PKI.
- [ ] In Entra: rights to register an application and to grant admin consent
      for Microsoft Graph application permissions.
- [ ] In Azure: rights to assign roles on the Environment scopes nsgfw will
      manage.
- [ ] Outbound HTTPS from the host to GHCR, the tenant's Entra endpoints,
      Microsoft Graph, Azure Resource Manager and the other endpoints your
      features need (Key Vault, SMTP, webhooks).

Run step 1 as any user with `gh` signed in. Run steps 2 to 5 as root, for
example after `sudo -s`, in one shell: later blocks reuse `S` and `umask` from
step 2.1.

## 1. Get the installation archive

Every successful CI run on `main` publishes the image and attaches an
installation archive to the run. The archive's `.env.example` pins that image by
digest, and its SQL grant scripts belong to the same build. Install from the
archive and do not pull `:main`: the tag moves to the next build, whose grants
can differ from the scripts on your host.

Download the archive of the newest successful run and change into its Compose
directory:

```sh
run=$(gh run list --repo mfgAkilae/nsgfw --workflow ci.yml --branch main \
  --event push --status success --limit 1 --json databaseId --jq '.[0].databaseId')
sha=$(gh run view "$run" --repo mfgAkilae/nsgfw --json headSha --jq .headSha)
gh run download "$run" --repo mfgAkilae/nsgfw --name "nsgfw-installation-$sha" --dir nsgfw-download
mkdir nsgfw-$sha
tar --no-same-owner -xzf nsgfw-download/nsgfw-installation.tar.gz -C nsgfw-$sha
cd nsgfw-$sha/infra/compose
grep NSGFW_IMAGE .env.example
```

The last command prints the pinned image, for example
`NSGFW_IMAGE=ghcr.io/mfgakilae/nsgfw@sha256:37ee…`.

- In the browser, the archive is under **Artifacts** on the run's summary
  page. Downloading it requires a GitHub sign-in.
- Artifacts expire after the repository's retention period. If the download
  finds no artifact, pick an older successful run with `--limit 5`.
- To install from a source checkout instead, check out the archive's commit
  and copy the archive's `.env.example` into `infra/compose`.

## 2. Create secrets and certificates

All secrets live in one directory outside the archive, here
`/srv/nsgfw/secrets`. The containers mount single files and subdirectories
from it, so the directory itself stays root-only. Keep the certificate
authority keys in `/srv/nsgfw/pki`. No container mounts that directory.

```text
/srv/nsgfw/secrets/          NSGFW_SECRETS_DIR
  admin-password             PostgreSQL superuser
  owner-password             schema owner, used by migrate and grants
  api-password               api login
  runtime-password           worker login
  db-ca.crt                  CA that issued db.crt
  db-tls/db.crt              PostgreSQL server certificate, SAN DNS:db
  db-tls/db.key
  web-tls/web.crt            console certificate with its chain
  web-tls/web.key
  tool-identity/tool.pem     Tool certificate and private key
/srv/nsgfw/pki/              CA and Tool keys, never mounted
```

| File                     | Read by                                                   | Owner, mode and ACL                |
| ------------------------ | --------------------------------------------------------- | ---------------------------------- |
| `admin-password`         | `db` entrypoint as root                                   | root, 0600                         |
| `owner-password`         | `db` init (UID 70), `migrate` (UID 1000), `grants` (root) | root, 0600, `u:70:r`, `u:1000:r`   |
| `api-password`           | `db` init (UID 70), `api` (UID 1000)                      | root, 0600, `u:70:r`, `u:1000:r`   |
| `runtime-password`       | `db` init (UID 70), `worker` (UID 1000)                   | root, 0600, `u:70:r`, `u:1000:r`   |
| `db-ca.crt`              | `migrate`, `grants`, `api`, `worker`                      | root, 0644                         |
| `db-tls/` and its files  | PostgreSQL (UID 70)                                       | UID 70, directory 0700, files 0600 |
| `web-tls/` and its files | Caddy (root)                                              | root, directory 0700, files 0600   |
| `tool-identity/`         | `api` and `worker` (UID 1000)                             | root, 0700, `u:1000:x`             |
| `tool-identity/tool.pem` | `api` and `worker` (UID 1000)                             | root, 0600, `u:1000:r`             |

UID 70 is the `postgres` user of `postgres:17-alpine`. UID 1000 is the `node`
user of the nsgfw image. The ACLs assume rootful Docker, where these UIDs are
the same on the host.

### 2.1 Directories and database passwords

`umask 077` makes every new file and directory private to root. Keep it set
for all blocks in this step.

```sh
umask 077
S=/srv/nsgfw/secrets
mkdir -p "$S/db-tls" "$S/web-tls" "$S/tool-identity" /srv/nsgfw/pki
for name in admin owner api runtime; do
  openssl rand -hex 32 > "$S/$name-password"
done
```

Each password must be lowercase hex. The init script and the app entrypoint
reject any other value.

### 2.2 PostgreSQL certificate authority and server certificate

The app and `grants` connect with `sslmode=verify-full`, so the server
certificate must name the host `db`. This block creates a private CA and a
server certificate with the SAN `DNS:db`:

```sh
cd /srv/nsgfw/pki
openssl req -x509 -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
  -keyout db-ca.key -out db-ca.crt -days 3650 -subj "/CN=nsgfw database CA"
openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
  -keyout "$S/db-tls/db.key" -out db.csr -subj "/CN=db"
printf '%s\n' 'basicConstraints=CA:FALSE' 'keyUsage=critical,digitalSignature' \
  'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:db' > db.ext
openssl x509 -req -in db.csr -CA db-ca.crt -CAkey db-ca.key -CAcreateserial \
  -days 825 -extfile db.ext -out "$S/db-tls/db.crt"
cp db-ca.crt "$S/db-ca.crt"
openssl verify -CAfile "$S/db-ca.crt" "$S/db-tls/db.crt"
cd - > /dev/null
```

The last command prints `…/db.crt: OK`. To use an existing PKI instead, put a
server certificate with the SAN `DNS:db` in `db-tls/db.crt`, its key in
`db-tls/db.key` and the issuing CA bundle in `db-ca.crt`.

### 2.3 Tool certificate

The api and the worker sign in to Entra as the Tool identity with a
certificate. They read one unencrypted PEM file that holds the certificate
and its private key. The app checks that both match.

```sh
cd /srv/nsgfw/pki
openssl req -x509 -new -nodes -newkey rsa:3072 -keyout tool.key -out tool.crt \
  -days 365 -subj "/CN=nsgfw Tool identity"
cat tool.crt tool.key > "$S/tool-identity/tool.pem"
cd - > /dev/null
```

Upload `/srv/nsgfw/pki/tool.crt` to the app registration in step 3. Keep
`tool.key` in your secret manager and remove it from the host. For production,
mount `tool-identity` from a protected memory-backed directory or an encrypted
volume.

### 2.4 Web certificate

Issue the console certificate from your own PKI for the DNS name in
`PUBLIC_ORIGIN`. Put the certificate followed by its chain in `web-tls/web.crt`
and the unencrypted key in `web-tls/web.key`. Caddy terminates TLS with these
files.

### 2.5 Ownership and ACLs

```sh
chmod 0644 "$S/db-ca.crt"
chown -R 70:70 "$S/db-tls"
for name in owner api runtime; do
  setfacl -m u:70:r,u:1000:r "$S/$name-password"
done
setfacl -m u:1000:x "$S/tool-identity"
setfacl -m u:1000:r "$S/tool-identity/tool.pem"
getfacl -p "$S/owner-password" "$S/tool-identity/tool.pem"
```

`getfacl` lists `user:70:r--` and `user:1000:r--` for `owner-password` and
`user:1000:r--` for `tool.pem`.

## 3. Register the Entra app

Create one single-tenant app registration. Its service principal is the Tool
identity for sign-in, Microsoft Graph and Azure
([ADR 0013](../../docs/adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md)).
The [identity configuration](../installation/identity.tf) shows the same
settings in Terraform.

| Setting                       | Value                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------- |
| Supported account types       | Single tenant                                                                                      |
| Redirect URI (Web)            | `<PUBLIC_ORIGIN>/auth/callback`, for example `https://nsgfw.example.com/auth/callback`             |
| Optional claim (ID token)     | `auth_time`                                                                                        |
| App role                      | `InstanceAdmin`, allowed member types Users/Groups and Applications                                |
| Assignment required           | Off                                                                                                |
| Role assignment               | Assign `InstanceAdmin` to the bootstrap operator on the enterprise application                     |
| Graph application permissions | `User.ReadBasic.All`, `GroupMember.Read.All`, `Application.Read.All`, then **Grant admin consent** |
| Certificate                   | Upload `/srv/nsgfw/pki/tool.crt` under **Certificates & secrets**                                  |
| Delegated API clients         | Optional: expose the `access_as_user` scope as in `identity.tf`                                    |

Note two IDs:

- the **application (client) ID** for `ENTRA_CLIENT_ID` in step 4;
- the **object ID of the service principal** (enterprise application) for
  Azure role assignments.

Give the service principal Azure access to the intended Environment and Zone
scopes with the [environment-access module](../environment-access) and the
[operator grants model](../../docs/adr/0014-operator-grants-azure-roles-tool-verifies.md).

## 4. Fill in `.env`

```sh
cp .env.example .env
```

Edit `.env`. Compose stops when a required value is missing (see
[Troubleshooting](#troubleshooting) for the exact messages). Leave `NSGFW_IMAGE`
as the archive set it.

| Variable                     | Required | Example                                | Meaning                                                                                                                            |
| ---------------------------- | -------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `NSGFW_IMAGE`                | yes      | `ghcr.io/mfgakilae/nsgfw@sha256:…`     | Image digest of this archive. Missing: `Use the image digest from the matching nsgfw installation archive`.                        |
| `NSGFW_SECRETS_DIR`          | yes      | `/srv/nsgfw/secrets`                   | Absolute path of the secrets directory from step 2, outside the archive.                                                           |
| `ENTRA_TENANT_ID`            | yes      | `00000000-0000-0000-0000-000000000000` | Directory (tenant) ID. Must be a GUID.                                                                                             |
| `ENTRA_CLIENT_ID`            | yes      | `00000000-0000-0000-0000-000000000000` | Application (client) ID from step 3. Must be a GUID.                                                                               |
| `PUBLIC_ORIGIN`              | yes      | `https://nsgfw.example.com`            | HTTPS origin users open, without a path. Put a non-default port here and in the redirect URI.                                      |
| `ACCESS_CONTACT`             | yes      | `network-operations@example.com`       | Contact shown to signed-in users without a Role. An Instance admin can change it under **Admin → Instance**.                       |
| `NSGFW_BIND`                 | no       | `127.0.0.1`                            | Host address the proxy listens on. Default `127.0.0.1`. For remote access, set the host interface and match `PUBLIC_ORIGIN`.       |
| `NSGFW_HTTPS_PORT`           | no       | `443`                                  | Host port of the proxy. Default `443`.                                                                                             |
| `NSGFW_TOOL_PATHS`           | no       | `'[{"source":…}]'`                     | JSON array of the Tool path flows, on one line in single quotes. See [Tool paths](../../README.md#tool-paths-and-no-self-lockout). |
| `NSGFW_TOOL_SUBNET_IDS`      | no       | `/subscriptions/…/subnets/nsgfw`       | Comma-separated ARM IDs of the subnets hosting this Instance.                                                                      |
| `NSGFW_KEY_VAULT_NAME`       | no       | `nsgfw-vault`                          | Worker only. Key Vault that holds the SMTP password and webhook URLs. The Tool identity needs Key Vault Secrets User on it.        |
| `NSGFW_MAIL_SENDER`          | no       | `nsgfw@example.com`                    | Worker only. Sender mailbox for e-mail alerts.                                                                                     |
| `NSGFW_SMTP_HOST`            | no       | `smtp.example.com`                     | Worker only. SMTP relay. Empty sends through Graph `Mail.Send`.                                                                    |
| `NSGFW_SMTP_PORT`            | no       | `587`                                  | Worker only. Default `587` with mandatory STARTTLS. `465` uses implicit TLS.                                                       |
| `NSGFW_SMTP_USER`            | no       | `nsgfw`                                | Worker only. SMTP login. Set together with `NSGFW_SMTP_PASSWORD_SECRET`.                                                           |
| `NSGFW_SMTP_PASSWORD_SECRET` | no       | `smtp-password`                        | Worker only. Name of the Key Vault secret that holds the SMTP password.                                                            |

Compose passes `NSGFW_TOOL_PATHS` and `NSGFW_TOOL_SUBNET_IDS` to `api` and
`worker` alike, as both need the same values. The
[alert channel runbook](../../docs/runbooks/alert-channel.md) explains the mail
settings. Compose does not pass other app settings, such as the GitHub App
settings in the [main README](../../README.md#terraform-environments-on-github)
or `NSGFW_RESTORE_MARKER` after a database recovery
([runbook](../../docs/runbooks/backup-recovery-exit.md)). Add those to the
`environment` of `api` and `worker` in `compose.yaml`.

Check the result:

```sh
docker compose config --quiet && echo OK
```

## 5. Start and check

Check first that the app user can read the Tool certificate. The command loads
the PEM as the app does and prints only the certificate's subject and expiry:

```sh
docker compose run --rm --no-deps --entrypoint node api -e '
const fs = require("node:fs"), crypto = require("node:crypto");
const pem = fs.readFileSync(process.env.ENTRA_CERTIFICATE_PATH, "utf8");
const cert = new crypto.X509Certificate(pem);
if (!cert.checkPrivateKey(crypto.createPrivateKey(pem))) throw new Error("key does not match");
console.log("uid", process.getuid(), cert.subject, "valid to", cert.validTo);'
```

Start the stack and list all containers, including the finished jobs:

```sh
docker compose up -d --wait --wait-timeout 120
docker compose ps -a
```

| Service   | Expected status  |
| --------- | ---------------- |
| `db`      | `Up … (healthy)` |
| `migrate` | `Exited (0)`     |
| `grants`  | `Exited (0)`     |
| `api`     | `Up … (healthy)` |
| `worker`  | `Up … (healthy)` |
| `proxy`   | `Up …`           |

On an empty volume, PostgreSQL first creates the three app logins. `api` and
`worker` use separate non-owner logins. Both need a Tool token and a Resource
Graph read for their startup Recovery check, so they become healthy only with
working Entra and Azure access.

Then open `PUBLIC_ORIGIN` and sign in as the bootstrap operator. Under
**Admin → Health**, check that the database jobs report no failures and that
the Tool certificate shows `valid`.

## Operate

### Restart

1. Run `docker compose down` in the Compose directory.
2. Run `docker compose up -d --wait --wait-timeout 120`.

Keep the `data` volume and the password files. Changing a password file alone
does not change the PostgreSQL login.

### Upgrade

1. Back up the database as in the
   [backup runbook](../../docs/runbooks/backup-recovery-exit.md).
2. Run `docker compose down` in the old Compose directory.
3. Get the new archive as in [step 1](#1-get-the-installation-archive).
4. Carry over your settings and keep the new image digest. Run in the new
   Compose directory, with `OLD` set to the old Compose directory:

   ```sh
   OLD=/path/to/nsgfw-<old-sha>/infra/compose
   grep -v '^NSGFW_IMAGE=' "$OLD/.env" > .env
   grep '^NSGFW_IMAGE=' .env.example >> .env
   ```

5. Run `docker compose up -d --wait --wait-timeout 120`. Compose names the
   project after the directory, `compose`, in every archive, so the new stack
   finds the existing `compose_data` volume. If you set `-p` or
   `COMPOSE_PROJECT_NAME`, use the same value again.
6. Check `docker compose ps -a` as in [step 5](#5-start-and-check). `migrate`
   and `grants` run again against the retained volume.

### Go back to the previous release

The older image starts on the database of the newer release: its `migrate`
adds nothing and exits 0. Read the
[steps and limits](../../docs/runbooks/backup-recovery-exit.md#go-back-to-the-previous-release)
first. They say which older archives can do this, and when an older worker
serves no Deployment.

1. Back up the database.
2. Run `docker compose down` in the current Compose directory. Without `-v`,
   so that the `data` volume stays.
3. Change into the Compose directory of the older archive. Its `.env` still
   pins the older image. Carry over settings you changed since the Upgrade,
   but not `NSGFW_IMAGE`. If you no longer have the directory, set it up from
   the older archive as in steps 3 and 4 of the [Upgrade](#upgrade).
4. Run `docker compose up -d --wait --wait-timeout 120` and check
   `docker compose ps -a` as in [step 5](#5-start-and-check).
5. `docker compose logs migrate` shows
   `The database is newer than this image, no migration ran.`

If `migrate` shows `Exited (1)`, run `docker compose down` there and start the
newer archive again.

### Rotate the Tool certificate

1. Create a new certificate and key:

   ```sh
   umask 077
   S=/srv/nsgfw/secrets
   cd /srv/nsgfw/pki
   openssl req -x509 -new -nodes -newkey rsa:3072 -keyout tool-next.key \
     -out tool-next.crt -days 365 -subj "/CN=nsgfw Tool identity"
   cat tool-next.crt tool-next.key > "$S/tool-identity/tool.pem.next"
   setfacl -m u:1000:r "$S/tool-identity/tool.pem.next"
   cd - > /dev/null
   ```

2. Upload `tool-next.crt` to the same app registration. Keep the old
   certificate there for now.
3. Replace the bundle in one step:

   ```sh
   mv "$S/tool-identity/tool.pem.next" "$S/tool-identity/tool.pem"
   ```

   The containers mount the directory, so they read the new file at the same
   path without a restart.

4. Sign in and check the Tool certificate in **Admin → Health**.
5. Remove the old certificate from the app registration. Move
   `tool-next.key` to your secret manager.

## Troubleshooting

Read a job's output with `docker compose logs migrate grants`.

| Symptom                                                                                                                                 | Cause                                                                                                | Fix                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compose stops with `Use the image digest from the matching nsgfw installation archive`                                                  | `.env` has no `NSGFW_IMAGE`.                                                                         | Copy the line from the archive's `.env.example`.                                                                                                           |
| Compose stops with `Set ENTRA_TENANT_ID` or another `Set …`                                                                             | A required variable is missing in `.env`.                                                            | Fill it in as in [step 4](#4-fill-in-env).                                                                                                                 |
| `db` restarts and its log names `db.key`                                                                                                | PostgreSQL cannot read its key, or the key is readable by others.                                    | `chown -R 70:70 "$S/db-tls"` and `chmod 0600 "$S/db-tls/db.key"`.                                                                                          |
| First start: `db` log shows `Database passwords must be lowercase hex.`                                                                 | A password file holds something other than lowercase hex.                                            | Recreate the files as in [step 2.1](#21-directories-and-database-passwords) and remove the volume of the failed first start with `docker compose down -v`. |
| `migrate` or `grants` shows `Exited (1)`                                                                                                | See its log. Common causes: an unreadable password file, a wrong CA, a certificate without `DNS:db`. | Check the ACLs from [step 2.5](#25-ownership-and-acls) and the certificate from [step 2.2](#22-postgresql-certificate-authority-and-server-certificate).   |
| `migrate` log: `Database migration … failed: …`                                                                                         | The message names the migration and the database's error. This run kept no migration.                | Fix the named cause and run `docker compose up -d --wait` again.                                                                                           |
| `migrate` log: `… previously executed migration … is missing`                                                                           | A build that is no later release of this archive migrated the database.                              | Install the archive that last ran on this database, or a later one.                                                                                        |
| `migrate`, `api` or `worker` log: `Database password must be lowercase hex.`                                                            | The container's password file is empty, unreadable or not hex.                                       | Check the file and its `u:1000:r` ACL.                                                                                                                     |
| `api` or `worker` exits with `… must be a GUID.`, `PUBLIC_ORIGIN must be an HTTPS origin.` or `ACCESS_CONTACT is required for sign-in.` | Invalid value in `.env`.                                                                             | Correct the value as in [step 4](#4-fill-in-env).                                                                                                          |
| `api` or `worker` exits with `NSGFW_TOOL_PATHS must contain a nonempty JSON array of Tool path flows.`                                  | Invalid JSON or quoting.                                                                             | Put the array on one line in single quotes.                                                                                                                |
| Sign-in returns 503 and Health shows the Tool certificate as `unavailable`                                                              | `tool.pem` is missing, unreadable for UID 1000, or its key does not match.                           | Restore the file and its ACL. Sign-in works again without a restart.                                                                                       |
| Logins fail after you changed a password file                                                                                           | The file changed, the PostgreSQL login did not.                                                      | Restore the old file, or change the login's password in PostgreSQL as well.                                                                                |

## Sizing and tuning

<details>
<summary>Worker and API limits, Preview threads, debounce and pools</summary>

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

</details>

## Manual validation

<details>
<summary>Compose run of 2026-11-29 with local Entra, Graph and ARM fixtures</summary>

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

</details>
