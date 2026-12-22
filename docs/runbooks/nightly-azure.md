# Enable the dedicated Azure test subscription

The `azure` Vitest project runs from the scheduled or manually dispatched workflow on `main`. Its NSG lifecycle test creates an unattached NSG under a random name in a dedicated resource group, checks the ARM resource ID, region, provisioning state and per-run tag, deletes it and verifies that ARM reports it absent. Keep the repository variable `NSGFW_AZURE_NIGHTLY` unset until live testing is authorized. [GitHub workflow](../../.github/workflows/azure-nightly.yml)

## One-time operator setup

1. Select the dedicated test subscription and an allowed region. Register `Microsoft.Network` and create an empty resource group named `nsgfw-nightly-<suffix>`, with lowercase letters, digits and hyphens. Record the subscription ID, tenant ID, region and group name in the protected GitHub Environment described below.
2. Create a new Entra application and service principal for the nightly job. Record its public client ID. Use a federated identity credential for authentication. Grant the principal access to create, read and delete NSGs in the fixture group and to read the status of its long-running network operations. The operator manages the resource group and provider registration. [Azure RBAC and asynchronous operations](https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/async-operations) · [GitHub Actions federation in Azure](https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect)
3. Create the GitHub Environment `azure-nightly`. Restrict deployment branches to `main` and protect changes to workflows on that branch. Configure the Entra federated credential with issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange` and the **exact, case-sensitive Environment subject** for this repository. For GitHub's immutable default the subject is `repo:OWNER@OWNER-ID/REPO@REPO-ID:environment:azure-nightly`. Use the repository's configured subject format if customized. The OIDC trust pins the repository and Environment, and the Environment policy pins the deployment branch. [GitHub OIDC subject formats](https://docs.github.com/en/actions/reference/security/oidc) · [Environment deployment branches](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
4. In that Environment, set `ARM_CLIENT_ID`, `ARM_TENANT_ID`, `NSGFW_TEST_SUBSCRIPTION_ID`, `NSGFW_TEST_REGION` and `NSGFW_TEST_RESOURCE_GROUP`. Store all real identifiers in GitHub configuration. The job requests `id-token: write` and exchanges the assertion in memory. Pull requests have no trigger for this workflow, and fork workflows cannot satisfy its repository check or the Entra trust.
5. When ready for live testing, set the **repository** variable `NSGFW_AZURE_NIGHTLY=1` and run **Nightly Azure tests** manually on `main`. Confirm that the NSG lifecycle test executed, the run succeeded, and the fixture group contains no NSG from the run. The workflow then runs daily at 02:11 UTC. Clear the variable to disable subsequent runs.

If a runner stops during a write, inspect its dedicated resource group for `nsgfw-nightly-<UUID>` NSGs. Match the UUID with the `nsgfw-nightly-fixture` tag and verify that the run is over before cleanup. A mismatched tag or any unrelated resource requires operator review.

The baseline NSG test uses only the nightly principal. The [linked-resource permission fixture](../../infra/tests/linked-access/README.md) requires separate setup and Tool identities to exercise its Writer checks. The [Terraform Data contract matrix](../../packages/contract/test/nightly/README.md) has its own opt-in and per-run resource groups.

### Hosting fixture and protected runner routes

Install each profile in its own pre-existing resource group, VNet, delegated
Container Apps subnet and endpoint subnet. Keep separate installer directories
and states (including access state). Both profiles own private DNS zones with
the same PostgreSQL and vault zone names. Link each copy only to its own VNet.
Use different globally available Instance names for the vaults and PostgreSQL
servers, including distinct names for every retained restore. Confirm name
availability in the target cloud before applying. A mock plan cannot reserve a
name or verify runner routing.

Install the private owner first. Keep its four custom roles in that state at a
scope covering both profiles' target environments. Export its accepted
`output -json role_definition_ids` map as `shared_role_definition_ids` in
the public installer's instance tfvars. Keep that owner for the lifetime of the
consumers. A pre-existing standalone role owner may instead supply both maps.
Before applying, check that exactly one state owns each definition and each
zone ARM ID. Do not switch an existing role-owning state to consumer mode.
The public plan should create zero role definitions and output the same four
IDs. Once the roles exist the installations can be maintained independently. The nightly principal needs read access to both apps, their
revisions, environments and named job executions. Record the accepted
installation outputs in the protected Environment.

After each install, and after a restore, run `plan` a second time with the same
inputs. It must show no change to the PostgreSQL servers or the Entra
application. The mocked plans start from an empty state and cannot check this.

| Protected setting | Private Instance | Filtered public Instance |
| --- | --- | --- |
| Resource group | `NSGFW_TEST_RESOURCE_GROUP` | `NSGFW_HOSTING_PUBLIC_RESOURCE_GROUP` |
| App name | `NSGFW_HOSTING_PRIVATE_NAME` and `NSGFW_HOSTING_NAME` (same value) | `NSGFW_HOSTING_PUBLIC_NAME` |
| App origin | `NSGFW_HOSTING_PRIVATE_ORIGIN` | `NSGFW_HOSTING_PUBLIC_ORIGIN` |
| Database host and generation | `NSGFW_HOSTING_DATABASE_HOST`, `NSGFW_HOSTING_DATABASE_GENERATION` | `NSGFW_HOSTING_PUBLIC_DATABASE_HOST`, `NSGFW_HOSTING_PUBLIC_DATABASE_GENERATION` |
| GHCR digest and successful execution name | `NSGFW_HOSTING_IMAGE`, `NSGFW_HOSTING_EXECUTION` | `NSGFW_HOSTING_PUBLIC_IMAGE`, `NSGFW_HOSTING_PUBLIC_EXECUTION` |

Update each pair of database outputs after a restore. For a split, provide
matching comma-separated digests and execution names for all images serving
that app. Set `NSGFW_HOSTING_PUBLIC_CIDRS` to its exact comma-separated IPv4
allowlist. Keep both deployments stable during the verification run.

Provision three dedicated, protected Linux runners with Node 24, IPv4 and
trusted system CAs. Restrict runner groups to the protected workflow on main.
The labels below are routing requirements; an operator must verify the actual
network routes and public NAT addresses when registering the runners.

| Perspective argument | Required runner label | Route and expected result |
| --- | --- | --- |
| `private` | `nsgfw-hosting-private` | Private VNet DNS and routing to the internal load balancer. The signed-out session endpoint returns 200. |
| `public-allowed` | `nsgfw-hosting-public-allowed` | Internet egress inside the allowlist. The same session endpoint returns 200. |
| `public-denied` | `nsgfw-hosting-public-denied` | Separate Internet egress outside all allowed CIDRs. The TLS-authenticated ingress returns 403. |

Run `node scripts/probe-hosting-network.mjs PROFILE ORIGIN > PROFILE.json`
once on each named route, supplying the matching protected origin. Use the
existing nightly opt-in and protected Environment for these jobs. They need
read access to the checkout only. Require successful jobs and transfer only
the three JSON reports as artifacts from the same workflow run and attempt.
Download them into one flat directory and pass its path as
`NSGFW_HOSTING_NETWORK_EVIDENCE_DIR` to the protected Azure test job.

The clients validate the TLS certificate and hostname, use the actual socket
peer, and query the signed-out session and both health paths over HTTPS.
Allowed clients must see sign-in available and 404 on both health paths.
The denied client must receive 403 on all three requests. DNS failures, TLS
errors, redirects and timeouts on HTTPS fail the probe. After reaching that
peer on HTTPS, a direct TCP connection to its port 8081 must be refused or time
out. A successful TCP connection fails the check.

The aggregator verifies runner identity, run, attempt, commit, origin and peer
against the environment's ARM-reported static IPv4 address. It checks the ingress
ports, IP rules and load balancer mode. On every serving revision it requires
a healthy running replica and HTTP liveness/readiness probes on port 8081
at `/livez` and `/readyz`. Each app's release and migration evidence must cover
all its traffic. A missing perspective or incomplete ARM response fails the
gate. The local HTTP/TLS and ARM fixtures cover the verifier; real DNS,
network policy, certificate trust and platform health require this protected run.
