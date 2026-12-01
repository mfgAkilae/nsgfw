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

### Restore and verify

Quiesce writes and ingress. Record the Instance ID, image digest, migration
level and UTC restore time. In Azure verify that the source server has a backup
covering that time and that its retention window has not expired. Use a
versioned, access-controlled backend and reserve the workspace during cutover.

For the first PITR set `restore` to the new name, source ARM ID and UTC time.
For the second PITR **append the entire previous restore object** to
`previous_restores` and put the new restore in `restore`. Keep creation order.
The first server keeps its state address `restored[0]` and the second gets
`restored[1]`. Each retains deletion protection. Use the previous server's
ARM ID as the source to recover changes made after the first cutover.

Run `./plan-restore.sh instance.tfvars.json /secure/path/new-backup-dir` in
the initialized Instance workspace. It saves a private state snapshot, checks
lineage, serial, source membership and checksum, then checks the saved plan
for the new PITR server and rejects a server deletion. Store the snapshot and
checksum in the protected backup store and verify the copy with
`sha256sum -c state.sha256`. State and saved plans may contain sensitive data.
Review the endpoint, DNS, Entra admin, migration and revision in the plan and
apply that exact plan from this module directory. Keep the old server and
snapshot until recovery is accepted. The application records the source and UTC
time during startup. Check the Recovery reason, Instance ID and Azure evidence
before reopening writes. Follow the [Recovery runbook](../../docs/runbooks/backup-recovery-exit.md).

### Size

The Instance runs two replicas of the combined container, each with 4 vCPU
and 8 GiB, the largest Consumption size. Each replica serves the API, starts
four Preview worker threads (`NSGFW_PREVIEW_WORKERS`) and runs the Deployment
Worker. The Deployment lease lets one worker write an Environment at a time.
A replica admits four Rule writes at once, so the second replica halves the
queue of a 20-Editor burst. In the [Full Estate measurement](../../docs/performance/preview-slots-29cb5350/README.md)
one 4 vCPU replica reached a Preview p95 of 3.8 s and two replicas 2.5 to
3.6 s, above the 2 s target for 200 NSGs. Memory peaked at 3.4 GiB per
replica plus the Deployment Worker's measured 0.45 GiB. Check the PostgreSQL
server's CPU when you raise replicas: the waves used up to two cores.

The optional `preview_tuning` input sets the Preview debounce (`debounce_ms`),
the Rule writes a replica admits at once (`rule_write_limit`) and its
database pool size (`database_pool_size`). Unset values keep 150 ms, four
writes and ten connections, the values the
[issue 212 measurement](../../docs/performance/preview-target-212/README.md)
chose. With them two replicas reached a Preview p95 of 2.9 s, still above
the 2 s target. The pool must keep four connections beyond the admitted
writes. Raising the admission had no measurable effect.

### Ingress and health

From a client on the VNet, resolve the private origin to the environment's
internal address and request the console over HTTPS. For public ingress, repeat
from an allowed CIDR and verify access is denied from an unlisted CIDR.
Both profiles expose app port 8080 behind HTTPS. Container Apps probes
`/livez` and `/readyz` on port 8081 inside the environment. Verify the serving
revision reports healthy, and verify the probe port is unreachable through
public ingress. Record client location, origin, revision and result. The [protected nightly runbook](../../docs/runbooks/nightly-azure.md#hosting-fixture-and-protected-runner-routes) describes the three network perspectives and the required reports.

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
