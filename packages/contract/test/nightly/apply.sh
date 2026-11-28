#!/usr/bin/env bash
set -euo pipefail

die() { echo "$*" >&2; exit 1; }
[[ $# == 2 ]] || die "Usage: bash apply.sh {terraform|tofu} {4|5}"
cli=$1
major=$2
[[ $cli == terraform || $cli == tofu ]] || die "Unexpected CLI"
[[ $major == 4 || $major == 5 ]] || die "Unexpected azurerm major"
[[ ${NSGFW_CONTRACT_APPLY:-} == 1 && ${GITHUB_ACTIONS:-} == true &&
   ${GITHUB_REPOSITORY:-} == mfgAkilae/nsgfw && ${GITHUB_REF:-} == refs/heads/main &&
   ( ${GITHUB_EVENT_NAME:-} == schedule || ${GITHUB_EVENT_NAME:-} == workflow_dispatch ) ]] ||
  die "Requires an opted-in nightly or manual run on mfgAkilae/nsgfw main"
[[ ${ARM_USE_OIDC:-} == true ]] || die "Expected the nightly OIDC principal"
: "${NSGFW_TEST_REGION:?}" "${NSGFW_TEST_SUBSCRIPTION_ID:?}" "${ARM_SUBSCRIPTION_ID:?}" "${ARM_CLIENT_ID:?}" "${ARM_TENANT_ID:?}"
uuid='^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$'
[[ $NSGFW_TEST_SUBSCRIPTION_ID =~ $uuid && $ARM_CLIENT_ID =~ $uuid && $ARM_TENANT_ID =~ $uuid &&
   ${NSGFW_TEST_SUBSCRIPTION_ID,,} == "${ARM_SUBSCRIPTION_ID,,}" ]] || die "Invalid sandbox identity"

aztest() { az "$@" --subscription "$NSGFW_TEST_SUBSCRIPTION_ID" --only-show-errors; }
session=$(aztest account show --query "join('|', [id, tenantId, user.type, user.name])" -o tsv)
[[ ${session,,} == "${ARM_SUBSCRIPTION_ID,,}|${ARM_TENANT_ID,,}|serviceprincipal|${ARM_CLIENT_ID,,}" ]] ||
  die "Azure CLI session does not match the nightly principal"

here=$(cd "$(dirname "$0")" && pwd)
marker=$(node -p 'require("node:crypto").randomUUID()')
group="nsgfw-nightly-contract-$marker"
work=$(mktemp -d)
attempted=0
cleanup() {
  local status=$? exists owner
  trap - EXIT
  if [[ $attempted == 1 ]]; then
    if ! exists=$(aztest group exists -n "$group" -o tsv); then
      status=1
    elif [[ ${exists,,} == true ]]; then
      if owner=$(aztest group show -n "$group" --query 'tags."nsgfw-nightly-fixture"' -o tsv) && [[ $owner == "$marker" ]]; then
        aztest group delete -n "$group" --yes -o none || status=1
      else
        echo "Ownership check failed for $group; inspect before cleanup" >&2
        status=1
      fi
    elif [[ ${exists,,} != false ]]; then
      status=1
    fi
  fi
  rm -rf -- "$work" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$work"
root="/subscriptions/$NSGFW_TEST_SUBSCRIPTION_ID/resourceGroups/$group"
net="$root/providers/Microsoft.Network"
subnet="$net/virtualNetworks/vnet/subnets/zone"
fixture() { node "$here/fixture.mjs" "$@" "$root" "$NSGFW_TEST_REGION"; }
read_arm() { aztest rest --method get --url "https://management.azure.com$1?api-version=2025-01-01" -o json; }

# Resolve the exact shipped HCL and the matrix provider before creating anything.
cp "$here/../../hcl/nsgfw.tf" .
cp "$here/providers.tf" .
mkdir matrix
cat >matrix/versions.tf <<EOF
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> $major.0"
    }
  }
}
EOF
fixture render 1
"$cli" init -input=false -backend=false
"$cli" validate
exists=$(aztest group exists -n "$group" -o tsv)
[[ ${exists,,} == false ]] || die "Sandbox group already exists"
attempted=1
echo "Creating $group"
aztest group create -n "$group" -l "$NSGFW_TEST_REGION" --tags "nsgfw-nightly-fixture=$marker" -o none
aztest network nsg create -g "$group" -n original --tags external-owner=seed -o none
aztest network asg create -g "$group" -n app --tags external-owner=seed -o none
aztest network vnet create -g "$group" -n vnet --address-prefixes 10.179.0.0/16 -o none
aztest network vnet subnet create -g "$group" --vnet-name vnet -n zone --address-prefixes 10.179.8.0/24 --network-security-group original -o none

"$cli" apply -input=false -auto-approve
observe() {
  read_arm "$subnet" >subnet.json
  read_arm "$net/networkSecurityGroups/original" >original.json
  read_arm "$net/networkSecurityGroups/target" >target.json
  read_arm "$net/applicationSecurityGroups/app" >app.json
  fixture verify "$1"
}
observe 1
for id in "$net/networkSecurityGroups/target" "$net/applicationSecurityGroups/app"; do
  aztest tag update --resource-id "$id" --operation Merge --tags external-change=between-applies -o none
done
fixture render 2
"$cli" plan -input=false -out=swap.tfplan
"$cli" show -json swap.tfplan >plan.json
fixture check-plan 2
"$cli" apply -input=false swap.tfplan
observe 2
"$cli" plan -input=false -detailed-exitcode
