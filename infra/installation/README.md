# Install an Azure Instance

Run from a Linux host that resolves private Azure DNS and reaches the endpoint
subnet on TCP 5432. Install Azure CLI with Container Apps job support, jq, psql
and Terraform or OpenTofu. Use an existing Azure CLI operator session in the
target tenant. Set ARM_SUBSCRIPTION_ID. Register the required resource providers
first. Use a durable, access-controlled Terraform state for each Instance.

Run `./install.sh` to create a reusable instance.tfvars.json interactively.
The installer reads the VNet prefix and DNS settings from the selected VNet.
Alternatively prepare inputs in advance.

Supply the variables illustrated in tests/installation.tftest.hcl in your own
tfvars file. Use a globally available name suitable for the vault, an existing
resource group, a dedicated Microsoft.App/environments delegated subnet and a
separate private endpoint subnet. Route egress through your NAT gateway or
routes and permit GHCR and its package CDN. Supply the VNet's DNS resolvers.
Private ingress is the default. For public ingress supply explicit IPv4 CIDRs.
PostgreSQL and Key Vault always use private endpoints. Choose geo-redundant
backups in supported paired regions. Pin the image from the release to its full
GHCR SHA-256 digest. The installation archive from a successful main CI run
includes that build's digest as its default. A source checkout requires an explicit digest.

The operator needs rights to create the resources, link DNS, assign the vault
role, define the four custom roles at the selected scope, create the Entra
application, and administer the database as the configured Entra administrator.
Run `./install.sh /path/to/instance.tfvars` or set TF_CLI=tofu.
Review the plan before confirming. The runner creates mapped database logins,
waits for the precise migration execution and applies serving grants before
deploying the revision. Repeat with the next release digest for upgrades.
The runtime uses its own managed identity for new database connections.

A privileged directory administrator runs the graph_admin_consent_command
output unless grant_graph_permissions was enabled by a privileged runner.
Assign InstanceAdmin on the enterprise application to the bootstrap operator.
Use the role_definition_ids and tool_principal_id outputs with the existing
environment-access module under each Environment owner's authority.

For a point-in-time restore, stop serving traffic, retain the source server and
set restore.new_name, restore.source_server_id and restore.time_utc. Review the
new server, endpoint, DNS, administrator and migration in the plan. Verify
the restored Instance ID and Azure state before reopening traffic. The module
passes NSGFW_RESTORE_MARKER to the application. This application revision has
no automatic restore-marker recovery interlock. Keep traffic and workers
isolated until the operator reconciles the restored state.

The installer writes a portable access handoff next to the Instance inputs.
An Environment owner runs `./access.sh HANDOFF production.tfvars.json` in the
same release with their own Azure credentials. Include an `environment` object
in the second file, for example
`{"environment":{"environment_scopes":["/subscriptions/<subscription-id>"],"deployment_mode":"ARM"}}`.
The object also accepts writer_scopes, asg_writer_scopes and flow_workspace from
environment-access. Choose a unique filename per Environment. Its basename
identifies the Terraform workspace. If the Instance operator also owns the
Environment, supply this file as the second argument to install.sh to run both
stages with separate plans and state.
