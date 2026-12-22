# Install an Azure Instance

This module installs one nsgfw Instance into an existing resource group and
VNet. You run it from a Linux host with Terraform or OpenTofu. An optional
second stage grants the Tool identity its Azure roles in each Environment.

- [What the installer creates](#what-the-installer-creates)
- [Before you start](#before-you-start)
- Install: [1. Download](#1-download-the-installation-archive) ·
  [2. State](#2-keep-the-terraform-state-durable) ·
  [3. Inputs](#3-describe-the-instance) ·
  [4. Apply](#4-run-the-installer) ·
  [5. Entra](#5-finish-the-entra-setup) ·
  [6. Environment access](#6-grant-azure-access-per-environment) ·
  [7. Check](#7-check-ingress-sign-in-and-health)
- Operate: [Upgrade](#upgrade) ·
  [Go back](#go-back-to-the-previous-release) · [GitHub App](#github-app) ·
  [Recover the database](#recover-the-database) · [Size](#size)
- [Troubleshooting](#troubleshooting)

## What the installer creates

```mermaid
flowchart LR
  users(["Console users"]) -- "HTTPS" --> app
  subgraph rg["Existing resource group and VNet"]
    subgraph appsubnet["Delegated Container Apps subnet"]
      app["Container App 'name'<br/>2 replicas, app port 8080<br/>probes on 8081"]
      job["Container Apps job<br/>'name'-migrate"]
    end
    subgraph pesubnet["Private endpoint subnet"]
      pepg["Private endpoint<br/>PostgreSQL"]
      pekv["Private endpoint<br/>Key Vault"]
    end
    pg[("PostgreSQL 17<br/>flexible server")]
    kv["Key Vault"]
    law["Log Analytics<br/>workspace"]
  end
  app -- "Tool identity" --> pepg --> pg
  job -- "migrator identity" --> pepg
  app -- "Tool identity" --> pekv --> kv
  app -. logs .-> law
  app -- "sign-in" --> entra["Entra app registration<br/>and service principal"]
  app -- "Tool identity with<br/>nsgfw custom roles" --> envs["Environments<br/>(subscriptions or<br/>management group)"]
```

| Resource                                     | Name                                                                         | Notes                                                                                                             |
| -------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| User-assigned managed identities             | `<name>-tool`, `<name>-migrator`                                             | The Tool identity runs the app. The migrator identity runs only the migration job.                                |
| Key Vault                                    | `<name>`                                                                     | RBAC mode, no public access. The Tool identity gets _Key Vault Secrets User_.                                     |
| PostgreSQL flexible server                   | `<name>`                                                                     | Version 17, `GP_Standard_D2ds_v5`, 32 GiB, 35 days backup retention, Entra authentication only, no public access. |
| Private endpoints                            | `<name>-postgres`, `<name>-vault`                                            | In the endpoint subnet.                                                                                           |
| Private DNS zones                            | `privatelink.postgres.database.azure.com`, `privatelink.vaultcore.azure.net` | Created in the resource group and linked to the VNet.                                                             |
| Log Analytics workspace                      | `<name>`                                                                     | 30 days retention.                                                                                                |
| Container Apps environment                   | `<name>`                                                                     | Consumption profile. Internal load balancer unless you set `public_ingress_cidrs`.                                |
| Private DNS zone for ingress                 | environment default domain                                                   | Private ingress only: wildcard A record to the environment's static IP, linked to the VNet.                       |
| Container Apps job                           | `<name>-migrate`                                                             | Runs the image with `--role migrate` once per new image or database.                                              |
| Container App                                | `<name>`                                                                     | Two replicas, 4 vCPU and 8 GiB each. HTTPS ingress to port 8080.                                                  |
| Entra app registration and service principal | `<name>`                                                                     | Sign-in, API scope `access_as_user`, app role `InstanceAdmin`, Graph application permissions.                     |
| Custom roles                                 | `nsgfw Reader`, `nsgfw Writer`, `nsgfw ASG Writer`, `nsgfw Flow Reader`      | Defined at `role_definition_scope`, unless the Instance reuses another installation's roles.                      |

The custom roles and their split follow
[ADR 0014](../../docs/adr/0014-operator-grants-azure-roles-tool-verifies.md).
The two identities and the separate migration job follow
[ADR 0013](../../docs/adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md)
and [ADR 0015](../../docs/adr/0015-separate-migrate-step-protects-audit-log.md).

## Before you start

### Installer host

The installer runs `psql` and `az` from your host against the private
endpoints, so the host must sit on or next to the VNet.

- [ ] Linux host with `bash` and GNU coreutils (`realpath`, `sha256sum`, `mktemp`).
- [ ] Terraform 1.15.x or OpenTofu 1.13.x. CI tests 1.15.7 and 1.13.10. For
      OpenTofu set `export TF_CLI=tofu`; the scripts and shell examples below
      all honor `TF_CLI`.
- [ ] Azure CLI with Container Apps job support: `az extension add --name containerapp`.
- [ ] `jq` and `psql` (PostgreSQL client).
- [ ] GitHub CLI `gh`, signed in, to download the installation archive.
- [ ] The host resolves private Azure DNS through the VNet and reaches the
      endpoint subnet on TCP 5432.
- [ ] An Azure CLI session (`az login`) in the target tenant, as the operator
      described below.

### Permissions

The operator who runs the installer needs every right in this table except
the last one. Terraform and the database step both use the operator's Azure
CLI session.

| Right                                                                                      | Why                                                                                                 |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Create resources in the resource group                                                     | Identities, Key Vault, PostgreSQL, endpoints, DNS zones, workspace, Container Apps.                 |
| Join the two subnets and link private DNS zones to the VNet                                | Private endpoints, Container Apps environment, DNS zone links.                                      |
| Create role assignments on the Key Vault                                                   | _Key Vault Secrets User_ for the Tool identity.                                                     |
| Create role definitions at `role_definition_scope` (default: tenant root management group) | The four custom roles. Not needed with `shared_role_definition_ids`.                                |
| Create an Entra application                                                                | App registration, service principal, federated credential for the Tool identity.                    |
| Be the database Entra administrator in `database_admin`, or a member of that group         | The installer creates the database logins with your token.                                          |
| Privileged directory administrator (separate person is fine)                               | Admin consent for the three Graph application permissions, see [step 5](#5-finish-the-entra-setup). |

Each Environment owner later needs the right to create role assignments at
their Environment scopes and on their flow-data workspace.

### Subscription, network and DNS

- [ ] `ARM_SUBSCRIPTION_ID` names the target subscription.
- [ ] The resource providers are registered. The module does not register
      them (`resource_provider_registrations = "none"`). It uses
      `Microsoft.App`, `Microsoft.DBforPostgreSQL`, `Microsoft.KeyVault`,
      `Microsoft.ManagedIdentity`, `Microsoft.Network` and
      `Microsoft.OperationalInsights`.
- [ ] An existing resource group and VNet.
- [ ] A dedicated subnet delegated to `Microsoft.App/environments`.
- [ ] A separate subnet for the private endpoints.
- [ ] Egress from the Container Apps subnet through your NAT gateway or
      routes, with GHCR and its package CDN allowed.
- [ ] The VNet's DNS resolvers. The installer reads them from the VNet and
      falls back to Azure DNS `168.63.129.16`.
- [ ] The VNet has no other links to zones named
      `privatelink.postgres.database.azure.com` or
      `privatelink.vaultcore.azure.net`. The module creates and links its own.
- [ ] A globally unique Instance name. It names the Key Vault and the
      PostgreSQL server, so use 3 to 24 lowercase letters, digits and hyphens,
      starting with a letter.
- [ ] Private ingress (default) or a list of specific public IPv4 CIDRs.

## Install

### 1. Download the installation archive

Install from the archive of a successful `main` run of
[CI](../../.github/workflows/ci.yml). CI publishes the image only after the
whole pipeline passed, and the archive pins that exact build by its SHA-256
digest. A tag such as `:main` can move. A digest cannot.

Create a working directory for this Instance. Your inputs and handoff files
live here and outlive each release.

```bash
mkdir -p ~/nsgfw-<instance-name> && cd ~/nsgfw-<instance-name>

read -r run_id sha < <(gh run list --repo mfgAkilae/nsgfw --workflow ci.yml \
  --branch main --event push --status success --limit 1 \
  --json databaseId,headSha --jq '.[0] | "\(.databaseId) \(.headSha)"')
gh run download "$run_id" --repo mfgAkilae/nsgfw \
  --name "nsgfw-installation-$sha" --dir "download-$sha"

release="$PWD/release-$sha"
mkdir "$release"
tar -xzf "download-$sha/nsgfw-installation.tar.gz" -C "$release"
cat "$release/infra/installation/release.auto.tfvars.json"
```

The last command prints the pinned image, for example
`{"image": "ghcr.io/mfgakilae/nsgfw@sha256:<digest>"}`. Terraform loads this file
automatically. Actions artifacts expire, so keep a copy of the archive you
installed.

From a source checkout there is no `release.auto.tfvars.json`. Then set
`image` yourself to a full GHCR digest (`ghcr.io/…@sha256:<64 hex>`). The
installer asks for it.

### 2. Keep the Terraform state durable

The module has no backend block. Without one, Terraform writes the state into
the release directory, and the next release would start without it. The state
holds sensitive data. Use one durable, versioned, access-controlled state per
Instance.

For example, with an existing Azure Storage account and Blob container (grant
_Storage Blob Data Contributor_ on that container to the Instance operator and
to each Environment owner who runs `access.sh` with their own credentials when
using `use_azuread_auth = true`), add a `backend.tf` to both module directories
of the release:

```bash
cat > "$release/infra/installation/backend.tf" <<'HCL'
terraform {
  backend "azurerm" {
    resource_group_name  = "<state-resource-group>"
    storage_account_name = "<state-storage-account>"
    container_name       = "<state-container>"
    key                  = "<instance-name>.tfstate"
    use_azuread_auth     = true
  }
}
HCL
sed 's/\.tfstate"/-access.tfstate"/' \
  "$release/infra/installation/backend.tf" > "$release/infra/installation/access/backend.tf"
```

Replace the `<…>` values before you continue. Copy both files into every new
release.

### 3. Describe the Instance

The installer stores the inputs in a `.tfvars.json` file. You can let it ask
the questions (3a) or write the file yourself (3b).

#### 3a. Interactive

```bash
export ARM_SUBSCRIPTION_ID=<subscription-id>
bash "$release/infra/installation/install.sh" instance.tfvars.json
```

If `instance.tfvars.json` does not exist yet, the installer asks for the
values in the table below and writes the file. It reads the subnet prefix
and the DNS servers from the selected VNet. Then it continues with
[step 4](#4-run-the-installer). Add optional inputs to the file later and run
the installer again.

#### 3b. Prepared file

Copy this template to `instance.tfvars.json` and replace every `<…>` value:

```json
{
  "name": "<instance-name>",
  "resource_group_name": "<resource-group>",
  "location": "<region>",
  "vnet_id": "/subscriptions/<subscription-id>/resourceGroups/<vnet-resource-group>/providers/Microsoft.Network/virtualNetworks/<vnet>",
  "container_subnet_id": "/subscriptions/<subscription-id>/resourceGroups/<vnet-resource-group>/providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<container-apps-subnet>",
  "endpoint_subnet_id": "/subscriptions/<subscription-id>/resourceGroups/<vnet-resource-group>/providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<endpoint-subnet>",
  "container_subnet_prefix": "<container-apps-subnet-cidr>",
  "dns_servers": ["168.63.129.16"],
  "access_contact": "<contact shown on the sign-in page>",
  "database_admin": {
    "name": "<entra-group-or-user-name>",
    "object_id": "<entra-object-id>",
    "type": "Group"
  },
  "public_ingress_cidrs": []
}
```

The test fixture
[`tests/installation.tftest.hcl`](tests/installation.tftest.hcl) shows a full
set of valid values.

#### Inputs

| Input                              | Required                         | Example                                                          | Meaning                                                                                                                                                              |
| ---------------------------------- | -------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                             | yes                              | `nsgfw-prod`                                                     | Instance name. Names the Key Vault, PostgreSQL server, Container App and Entra application. Globally unique.                                                         |
| `resource_group_name`              | yes                              | `rg-nsgfw`                                                       | Existing resource group for all resources.                                                                                                                           |
| `location`                         | yes                              | `westeurope`                                                     | Azure region name.                                                                                                                                                   |
| `vnet_id`                          | yes                              | `/subscriptions/…/virtualNetworks/vnet-hub`                      | VNet for the DNS zone links.                                                                                                                                         |
| `container_subnet_id`              | yes                              | `…/subnets/aca`                                                  | Subnet delegated to `Microsoft.App/environments`.                                                                                                                    |
| `endpoint_subnet_id`               | yes                              | `…/subnets/endpoints`                                            | Subnet for the PostgreSQL and Key Vault private endpoints.                                                                                                           |
| `container_subnet_prefix`          | yes                              | `10.0.0.0/24`                                                    | Address prefix of the Container Apps subnet. Source of the tool's own Tool paths to the database, Key Vault and DNS.                                                 |
| `access_contact`                   | yes                              | `netops@example.com`                                             | Contact shown on sign-in.                                                                                                                                            |
| `database_admin`                   | yes                              | `{"name":"nsgfw-dba","object_id":"…","type":"Group"}`            | Entra administrator of the server. `type` is `User`, `Group` or `ServicePrincipal`. The installer connects with your token as this principal.                        |
| `image`                            | from the archive                 | `ghcr.io/mfgakilae/nsgfw@sha256:…`                               | Release image pinned by digest. Comes from `release.auto.tfvars.json`.                                                                                               |
| `dns_servers`                      | no, `["168.63.129.16"]`          | `["10.0.0.4"]`                                                   | DNS resolvers of the VNet. Tool path destinations on TCP and UDP 53.                                                                                                 |
| `public_ingress_cidrs`             | no, `[]`                         | `["192.0.2.0/24"]`                                               | Empty means private ingress. Otherwise public ingress, allowed only from these IPv4 CIDRs. `/0` is rejected.                                                         |
| `geo_redundant_backup_enabled`     | no, automatic                    | `true`                                                           | Geo-redundant database backups. Unset, the installer turns them on when the region has a paired region. Azure sets this only at server creation.                     |
| `role_definition_scope`            | no, tenant root management group | `/providers/Microsoft.Management/managementGroups/platform`      | Where the four custom roles are defined and assignable. A management group, or one subscription for a small Instance.                                                |
| `additional_flow_subscription_ids` | no, `[]`                         | `["<subscription-id>"]`                                          | Subscriptions with flow-data workspaces outside the role scope. Extends only `nsgfw Flow Reader`.                                                                    |
| `shared_role_definition_ids`       | no                               | `{"Reader":"…","Writer":"…","ASG Writer":"…","Flow Reader":"…"}` | Reuse the four roles of another installation instead of defining them. Use that installation's `role_definition_ids` output. Exactly one state owns the definitions. |
| `grant_graph_permissions`          | no, `false`                      | `true`                                                           | Grant the Graph application permissions during apply. Needs a privileged directory role for the runner.                                                              |
| `alert_mail`                       | no                               | `{"sender":"nsgfw@example.com","smtp_host":"relay.example.com"}` | Sender mailbox and optional SMTP relay (`smtp_port` defaults to 587). `smtp_password_secret` names a Key Vault secret.                                               |
| `github_app`                       | no                               | `{"app_id":"…","key_secret_uri":"https://…"}`                    | GitHub App for Terraform Environments on GitHub. See [GitHub App](#github-app).                                                                                      |
| `preview_tuning`                   | no, `{}`                         | `{"rule_write_limit":4}`                                         | Preview debounce, Rule write admission and database pool size per replica. See [Size](#size).                                                                        |
| `restore`, `previous_restores`     | no                               | see [Recover the database](#recover-the-database)                | Point-in-time recovery into a new server.                                                                                                                            |

### 4. Run the installer

```bash
export ARM_SUBSCRIPTION_ID=<subscription-id>
bash "$release/infra/installation/install.sh" instance.tfvars.json
```

The installer runs `init` and `apply -parallelism=1`. Terraform shows the plan
and asks for confirmation. Check the subscription, the Instance name, the
ingress mode and the role scope before you type `yes`.

During the apply, in this order:

1. Terraform creates the Azure resources, the Entra application and the
   custom roles, and makes `database_admin` the server's Entra administrator.
2. `database.sh logins` connects from your host and maps the database logins
   `nsgfw_tool` and `nsgfw_migrator` to the two identities.
3. Terraform starts the migration job and waits for exactly that execution,
   at most 10 minutes. It checks the image, arguments and database of the
   finished run.
4. `database.sh grants` applies the serving grants.
5. Terraform deploys the Container App revision. The runtime opens new
   database connections with its own managed identity.

At the end the installer writes the Environment owner handoff
`instance.tfvars.json.access.tfvars.json` next to your inputs. It holds the
Tool identity's principal ID and the four role definition IDs.

Read the outputs:

```bash
"${TF_CLI:-terraform}" -chdir="$release/infra/installation" output
```

| Output                        | Use                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------- |
| `origin`                      | Console URL, `https://<name>.<environment default domain>`.                     |
| `graph_admin_consent_command` | Command for the directory administrator. `null` with `grant_graph_permissions`. |
| `tool_principal_id`           | Object ID of the Tool identity, for the Environment owners.                     |
| `role_definition_ids`         | The four custom role IDs, for the Environment owners and peer installations.    |
| `database_host`               | FQDN of the active PostgreSQL server.                                           |
| `database_generation`         | ID of the current database login generation.                                    |

<details>
<summary>Run plan and apply as separate steps</summary>

Use this when someone else reviews the plan before it is applied. A saved plan
contains sensitive data. Delete it after the apply.

```bash
module="$release/infra/installation"
"${TF_CLI:-terraform}" -chdir="$module" init -input=false
"${TF_CLI:-terraform}" -chdir="$module" plan -var-file="$PWD/instance.tfvars.json" -out="$PWD/instance.plan"
"${TF_CLI:-terraform}" -chdir="$module" show "$PWD/instance.plan"
"${TF_CLI:-terraform}" -chdir="$module" apply -parallelism=1 "$PWD/instance.plan"
"${TF_CLI:-terraform}" -chdir="$module" output -json \
  | jq -e '{tool_principal_id:.tool_principal_id.value,role_definition_ids:.role_definition_ids.value}' \
  > instance.tfvars.json.access.tfvars.json
rm instance.plan
```

`-chdir` changes the base for relative paths, so pass absolute paths.

</details>

### 5. Finish the Entra setup

1. Grant admin consent for the Graph application permissions
   `User.ReadBasic.All`, `GroupMember.Read.All` and `Application.Read.All`.
   Skip this step if `grant_graph_permissions` was `true` and a privileged
   runner applied it. Otherwise a privileged directory administrator runs the
   command from the output:

   ```bash
   "${TF_CLI:-terraform}" -chdir="$release/infra/installation" output -raw graph_admin_consent_command
   # prints: az ad app permission admin-consent --id <client-id>
   ```

2. Assign the app role **Instance administrator** (`InstanceAdmin`) on the
   enterprise application `<name>` to the bootstrap operator. In the Entra
   admin center: **Enterprise applications → `<name>` → Users and groups →
   Add user/group**.

The Azure CLI is pre-authorized for the API scope `access_as_user` on
`api://<client-id>`.

### 6. Grant Azure access per Environment

Each Environment owner grants the Tool identity its roles under their own
authority, with their own Azure credentials, from the same release. The stage
keeps its own state per Environment, in the backend from `access/backend.tf`
([step 2](#2-keep-the-terraform-state-durable)).

1. The Instance operator passes the handoff file
   `instance.tfvars.json.access.tfvars.json` to the Environment owner.
2. The owner writes one file per Environment. The basename becomes the
   Terraform workspace, so pick a unique name of letters, digits, `_` or `-`,
   not `default`:

   ```json
   {
     "environment": {
       "environment_scopes": ["/subscriptions/<subscription-id>"],
       "deployment_mode": "ARM"
     }
   }
   ```

3. The owner runs:

   ```bash
   bash "$release/infra/installation/access.sh" instance.tfvars.json.access.tfvars.json production.tfvars.json
   ```

| Field                | Required       | Meaning                                                                                                                 |
| -------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `environment_scopes` | yes            | One management group ID or one or more subscription IDs. Gets `nsgfw Reader`.                                           |
| `deployment_mode`    | no, `ARM`      | `ARM` or `Terraform`. Only ARM Environments get write roles.                                                            |
| `writer_scopes`      | no, all scopes | ARM only. Narrow `nsgfw Writer` to subscriptions or resource groups inside the Environment, or `[]` for discovery only. |
| `asg_writer_scopes`  | no, `[]`       | Scopes with tool-written ASG membership. Gets `nsgfw ASG Writer`. Each must lie inside a Writer scope.                  |
| `flow_workspace`     | no             | `{"id": "<Log Analytics workspace ID>"}`. Gets `nsgfw Flow Reader` with a condition.                                    |

If the Instance operator also owns the Environment, pass the Environment file
as the second argument to `install.sh`. It runs both stages with separate
plans and states:

```bash
bash "$release/infra/installation/install.sh" instance.tfvars.json production.tfvars.json
```

### 7. Check ingress, sign-in and health

Both ingress modes expose the app port 8080 behind HTTPS. Container Apps
probes `/livez` and `/readyz` on port 8081 inside the environment.

1. Get the origin:

   ```bash
   origin=$("${TF_CLI:-terraform}" -chdir="$release/infra/installation" output -raw origin)
   echo "$origin"
   ```

2. **Private ingress:** from a client on the VNet, check that the origin's
   host name resolves to the environment's static IP, then open the console:

   ```bash
   getent hosts "${origin#https://}"
   az containerapp env show -n <instance-name> -g <resource-group> --query properties.staticIp -o tsv
   curl -sS -o /dev/null -w '%{http_code}\n' "$origin/"
   ```

   **Public ingress:** repeat from an allowed CIDR. From a CIDR outside the
   list, the request must be denied.

3. Check that the probe port is unreachable through ingress. The app port does
   not serve the probes, so this returns `404`:

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' "$origin/livez"
   ```

4. Check that the serving revision is healthy:

   ```bash
   az containerapp revision list -n <instance-name> -g <resource-group> \
     --query "[].{revision:name,active:properties.active,health:properties.healthState}" -o table
   ```

5. Sign in as the bootstrap operator from [step 5](#5-finish-the-entra-setup)
   and open **Admin → Health**.
6. Record the client location, origin, revision and result.

The
[protected nightly runbook](../../docs/runbooks/nightly-azure.md#hosting-fixture-and-protected-runner-routes)
describes the three network perspectives and the reports it requires.

## Operate

### Upgrade

1. Download the newer archive as in [step 1](#1-download-the-installation-archive)
   into a new `release-<sha>` directory.
2. Copy your `backend.tf` files from [step 2](#2-keep-the-terraform-state-durable)
   into the new release.
3. If `instance.tfvars.json` contains an `"image"` key (for example after an
   initial install from a source checkout), remove it so the explicit
   `-var-file` does not override `$release/infra/installation/release.auto.tfvars.json`:

   ```bash
   jq 'del(.image)' instance.tfvars.json > instance.tfvars.json.tmp \
     && mv instance.tfvars.json.tmp instance.tfvars.json
   ```

4. Run the installer with the same inputs:

   ```bash
   bash "$release/infra/installation/install.sh" instance.tfvars.json
   ```

   Check in the plan that the Container App and migration job move to the exact
   digest in `$release/infra/installation/release.auto.tfvars.json` before you
   type `yes`. The plan must not change `zone` of a PostgreSQL server or
   `identifier_uris` of the Entra application. Azure and a separate resource
   set them, and the module leaves them alone. Terraform runs a new migration
   execution and the serving grants before it deploys the new revision.

5. Repeat the checks from [step 7](#7-check-ingress-sign-in-and-health).

### Go back to the previous release

The older image starts on the database of the newer release: its migration job
adds nothing and succeeds. Read the
[steps and limits](../../docs/runbooks/backup-recovery-exit.md#go-back-to-the-previous-release)
first. They say which older archives can do this, and when an older worker
serves no Deployment.

1. Use the `release-<sha>` directory of the older archive with your
   `backend.tf` files in place, so that it works on the same Terraform state.
2. Run the installer of that directory with the same inputs, as in the
   [Upgrade](#upgrade). Terraform warns about inputs that the older release
   does not know and ignores them.
3. In the plan, the Container App and the migration job must move to the older
   digest. Do not apply a plan that deletes the PostgreSQL server, the Key
   Vault or the Entra application.
4. Repeat the checks from [step 7](#7-check-ingress-sign-in-and-health).

If the migration job fails, Terraform stops before it changes the Container
App, and the newer revision keeps running. The migration job then points to
the older image, so run the newer installer again.

### GitHub App

Terraform Environments on GitHub need the App ID and the private key of one
[GitHub App](../../docs/operations-reference.md#terraform-environments-on-github).
Azure DevOps needs neither.

1. Store the App's private key (PEM) as a secret in the Key Vault `<name>`. The
   vault has no public access, so do this from a host on the VNet, with a role
   that may write secrets, such as _Key Vault Secrets Officer_:

   ```bash
   az keyvault secret set --vault-name <instance-name> --name github-app-key --file <private-key>.pem
   ```

   The Tool identity can already read it. For a secret in another vault, give
   the Tool identity _Key Vault Secrets User_ there and make sure the Container
   Apps subnet reaches that vault.

2. Add the input to `instance.tfvars.json`:

   ```json
   {
     "github_app": {
       "app_id": "<app-id>",
       "key_secret_uri": "https://<instance-name>.vault.azure.net/secrets/github-app-key"
     }
   }
   ```

3. Run the [installer](#4-run-the-installer) again. It deploys a revision with
   `NSGFW_GITHUB_APP_ID` and `NSGFW_GITHUB_APP_KEY_SECRET`. Do not set the two
   on the Container App by hand: the next run removes them.

### Recover the database

A database recovery creates a new PostgreSQL server from a point in time
(Azure: point-in-time restore). Every recovered server keeps deletion
protection, and the old server stays.

**Prepare**

1. Quiesce writes and ingress.
2. Record the Instance ID, image digest, migration level and UTC recovery point.
3. In Azure, verify that the source server has a backup that covers that time
   and that its retention window has not expired.
4. Use a versioned, access-controlled backend and reserve the workspace for
   the cutover.

**Set the recovery inputs**

5. Add the recovery keys to `instance.tfvars.json`. The source is the ARM ID
   of the server to recover from. The new name must be globally unique.

   First recovery:

   ```json
   {
     "restore": {
       "new_name": "<first-recovery>",
       "source_server_id": "/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/Microsoft.DBforPostgreSQL/flexibleServers/<instance-name>",
       "time_utc": "2026-11-28T09:30:00Z"
     }
   }
   ```

   Second recovery: **append the entire previous `restore` object** to
   `previous_restores` and put the new recovery in `restore`. Keep the creation
   order. To recover changes made after the first cutover, use the first
   recovered server's ARM ID as the source.

   ```json
   {
     "previous_restores": [
       {
         "new_name": "<first-recovery>",
         "source_server_id": "/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/Microsoft.DBforPostgreSQL/flexibleServers/<instance-name>",
         "time_utc": "2026-11-28T09:30:00Z"
       }
     ],
     "restore": {
       "new_name": "<second-recovery>",
       "source_server_id": "/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/Microsoft.DBforPostgreSQL/flexibleServers/<first-recovery>",
       "time_utc": "2026-11-29T14:00:00Z"
     }
   }
   ```

   The first recovered server keeps the state address `restored[0]`, the
   second gets `restored[1]`.

**Plan, store the snapshot, apply**

6. In the initialized Instance workspace, prepare the plan into a new private
   directory:

   ```bash
   bash "$release/infra/installation/plan-restore.sh" instance.tfvars.json /secure/path/<new-backup-dir>
   ```

   The script saves a private state snapshot and checks its lineage, serial,
   source membership and checksum. It then checks the saved plan for the new
   point-in-time server and rejects any server deletion.

7. Store `state.json` and `state.sha256` in the protected backup store. Verify
   the copy there with `sha256sum -c state.sha256`. State and saved plans may
   contain sensitive data.
8. Review the endpoint, DNS, Entra administrator, migration and revision in
   the plan:

   ```bash
   "${TF_CLI:-terraform}" -chdir="$release/infra/installation" show /secure/path/<new-backup-dir>/restore.plan
   ```

9. Apply exactly that plan from this module directory:

   ```bash
   "${TF_CLI:-terraform}" -chdir="$release/infra/installation" apply -parallelism=1 /secure/path/<new-backup-dir>/restore.plan
   ```

**Verify before reopening writes**

10. The application records the recovery source and UTC time at startup and
    enters Recovery mode
    ([ADR 0019](../../docs/adr/0019-instance-identity-in-the-database-and-recovery-mode.md)).
    Check the Recovery reason, Instance ID and Azure evidence.
11. Follow the [Recovery runbook](../../docs/runbooks/backup-recovery-exit.md).
12. Keep the old server and the snapshot until the recovery is accepted.

### Size

The sizes are fixed in `workload.tf` and `main.tf`. Only `preview_tuning` is
an input.

| Component     | Size                                                            |
| ------------- | --------------------------------------------------------------- |
| Container App | 2 replicas, each 4 vCPU and 8 GiB, the largest Consumption size |
| Migration job | 0.5 vCPU, 1 GiB, 540 s timeout, no retry                        |
| PostgreSQL    | `GP_Standard_D2ds_v5`, 32 GiB storage                           |

Each replica runs the combined container: it serves the API, starts four
Preview worker threads (`NSGFW_PREVIEW_WORKERS`) and runs the Deployment
Worker. The Deployment lease lets one worker write an Environment at a time.
A replica admits four Rule writes at once, so the second replica halves the
queue of a 20-Editor burst.

Measurements in the
[Full Estate measurement](../../docs/performance/preview-slots-29cb5350/README.md):

- One 4 vCPU replica reached a Preview p95 of 3.8 s. Two replicas reached
  2.5 to 3.6 s, above the 2 s target for 200 NSGs.
- Memory peaked at 3.4 GiB per replica plus the Deployment Worker's measured
  0.45 GiB.
- Check the PostgreSQL server's CPU when you raise replicas: the waves used up
  to two cores.

`preview_tuning` sets three values per replica:

| Field                | Default | Range     | Effect                                |
| -------------------- | ------- | --------- | ------------------------------------- |
| `debounce_ms`        | 150     | 0 to 2000 | Preview debounce in milliseconds.     |
| `rule_write_limit`   | 4       | 1 to 32   | Rule writes a replica admits at once. |
| `database_pool_size` | 10      | 5 to 100  | Database pool size.                   |

The pool must keep four connections beyond the admitted writes
(`rule_write_limit` ≤ `database_pool_size` − 4). The
[issue 212 measurement](../../docs/performance/preview-target-212/README.md)
chose the defaults. With them two replicas reached a Preview p95 of 2.9 s,
still above the 2 s target. Raising the admission had no measurable effect.

## Troubleshooting

| Symptom                                                                                     | Cause                                                                                                                    | Fix                                                                                                                                |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `Missing terraform` (or `az`, `psql`, `jq`)                                                 | A tool is not on `PATH`.                                                                                                 | Install it. For OpenTofu set `TF_CLI=tofu`.                                                                                        |
| `Set the target subscription ID`                                                            | `ARM_SUBSCRIPTION_ID` is not set.                                                                                        | `export ARM_SUBSCRIPTION_ID=<subscription-id>`.                                                                                    |
| `New input files require the .tfvars.json suffix`                                           | The new inputs file has another suffix.                                                                                  | Name it `<something>.tfvars.json`.                                                                                                 |
| Installer stops right after the subnet questions                                            | The VNet ID is wrong, or the Container Apps subnet name does not exist in that VNet.                                     | Check `az network vnet show --ids <vnet-id>` and the subnet name.                                                                  |
| `MissingSubscriptionRegistration` from Azure                                                | A resource provider is not registered. The module does not register providers.                                           | `az provider register --namespace <namespace>` for each provider in the [checklist](#subscription-network-and-dns).                |
| `Unknown Azure region`                                                                      | `location` is not a region name of the subscription.                                                                     | Use the `name` column of `az account list-locations -o table`.                                                                     |
| `Pin the GHCR release by SHA-256 digest.`                                                   | `image` has no digest, for example from a source checkout.                                                               | Install from the archive, or set `image` to `ghcr.io/…@sha256:<64 hex>`.                                                           |
| `Supply specific IPv4 CIDRs for public ingress.`                                            | `public_ingress_cidrs` contains `/0` or an invalid CIDR.                                                                 | List specific IPv4 CIDRs, or `[]` for private ingress.                                                                             |
| `Use a management group or subscription resource ID.`                                       | Wrong `role_definition_scope` format.                                                                                    | `/providers/Microsoft.Management/managementGroups/<id>` or `/subscriptions/<id>`.                                                  |
| `Supply the four distinct ARM role definition IDs from the owning installation.`            | `shared_role_definition_ids` is incomplete or repeats an ID.                                                             | Copy the owner's `role_definition_ids` output unchanged.                                                                           |
| `Set the App ID and the HTTPS Key Vault secret URI of the private key together.`            | A `github_app` value is empty, or the URI is no Key Vault secret URI.                                                    | See [GitHub App](#github-app).                                                                                                     |
| `Use a debounce of 0 to 2000 ms, …`                                                         | A `preview_tuning` value is out of range, or the pool keeps fewer than 4 spare connections.                              | See [Size](#size).                                                                                                                 |
| `psql` fails during `terraform_data.db_logins`                                              | The host cannot resolve the private DNS name or reach TCP 5432, or you are not `database_admin`.                         | Run from a host on the VNet. Sign in to `az` as the database administrator or a member of that group.                              |
| Error that `zone` can only be changed when exchanged with the standby zone                  | An archive that does not ignore the zone Azure assigned tries to clear it.                                               | Run the installer of a newer archive.                                                                                              |
| `Migration execution … ended with status …`                                                 | The migration job failed. Its log names the migration and the cause.                                                     | `az containerapp job execution list -n <instance-name>-migrate -g <resource-group> -o table`, then read its logs in Log Analytics. |
| `Timed out waiting for migration execution …`                                               | The execution ran longer than 10 minutes.                                                                                | Check the execution as above, then run the installer again.                                                                        |
| `Use a unique Environment filename ending in .tfvars.json`                                  | The Environment filename has other characters or is `default.tfvars.json`.                                               | Rename it, for example `production.tfvars.json`.                                                                                   |
| `Write scopes must be the Environment scope or a subscription or resource group within it.` | A `writer_scopes` or `asg_writer_scopes` entry lies outside `environment_scopes`.                                        | Narrow the scope.                                                                                                                  |
| `ASG Writer requires an ARM Writer assignment covering the selected scope.`                 | An `asg_writer_scopes` entry has no Writer scope above it.                                                               | Add a covering `writer_scopes` entry.                                                                                              |
| Terraform refuses to destroy `azurerm_postgresql_flexible_server.restored[…]`               | A new recovery replaced `restore` without appending the old one to `previous_restores`.                                  | Append the entire previous `restore` object to `previous_restores`.                                                                |
| `plan-restore.sh`: `mkdir: cannot create directory`                                         | The backup directory exists.                                                                                             | Pass a new directory.                                                                                                              |
| `plan-restore.sh` exits without a message                                                   | The source server is not in this state, or the plan deletes a server or does not create exactly one new recovery server. | Check `source_server_id`, `new_name` and the order of `previous_restores`.                                                         |
| Recovery mode after a recovery or a database copy                                           | Expected. The restore marker or an older database starts it.                                                             | Follow the [Recovery runbook](../../docs/runbooks/backup-recovery-exit.md).                                                        |
