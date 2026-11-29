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

The hosting check reads an operator-installed Instance in the fixture group.
Set NSGFW_HOSTING_NAME and copy database_host and database_generation from
the accepted Instance outputs into NSGFW_HOSTING_DATABASE_HOST and
NSGFW_HOSTING_DATABASE_GENERATION in the protected Environment. Record these
again after each restore. Set NSGFW_HOSTING_IMAGE and NSGFW_HOSTING_EXECUTION
to the verified GHCR digest reference and the specific successful execution.
For a traffic split, supply matching comma-separated image and execution lists
covering every served image. The nightly principal needs read access to revisions
and job executions. The check accounts for 100 percent of revision traffic and
compares each serving workload's image, database URL and generation against the
execution template and operator inputs. Missing template evidence fails the check.
Run the private and filtered-public client checks in the [installation
runbook](../../infra/installation/README.md) from their documented network locations.
