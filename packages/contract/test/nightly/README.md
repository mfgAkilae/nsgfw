# Data contract apply against Azure

The nightly workflow builds the contract package, selects the Terraform or OpenTofu CLI, signs in the Azure CLI with OIDC and runs one matrix cell per Linux runner. [Nightly workflow](../../../../.github/workflows/contract-nightly.yml)

After provisioning the federated principal, configure `NSGFW_TEST_SUBSCRIPTION_ID`, `NSGFW_TEST_REGION`, `ARM_TENANT_ID` and `ARM_CLIENT_ID` as variables in the protected `azure-nightly` environment. Use a dedicated test subscription with Microsoft.Network registered. The principal needs permission to create and delete the fixture resource group and manage its NSGs, ASG, virtual network, subnet and tags. [OIDC setup in #103](https://github.com/mfgAkilae/nsgfw/issues/103)

Set the repository variable `NSGFW_CONTRACT_APPLY=1` to enable scheduled and manual runs on `mfgAkilae/nsgfw`'s `main` branch. The job sets `ARM_USE_OIDC=true` and `ARM_SUBSCRIPTION_ID` and requests `id-token: write`. The harness verifies the CLI session's subscription, tenant and service principal before creating its sandbox.

```sh
bash packages/contract/test/nightly/apply.sh terraform 4
```

Pass `terraform` or `tofu` and azurerm major `4` or `5`. Each invocation uses local state and a uniquely named, tagged resource group. The first apply imports a tagged NSG and ASG and establishes the original subnet association. An external writer then adds tags. The second apply updates the rules, marker tags and subnet association. The harness checks that its saved plan contains exactly one in-place subnet update. ARM reads before and after assert both NSG associations, the subnet prefix, complete custom rule lists and external tags. The plan measures Terraform resource actions. ARM reads observe the resulting configuration. A final plan must have zero changes.

The exit trap deletes the group after checking its per-run ownership tag, including after a partial apply. If the runner is forcibly terminated, use the generated group name in the job log and check its `nsgfw-nightly-fixture` tag before manual cleanup.
