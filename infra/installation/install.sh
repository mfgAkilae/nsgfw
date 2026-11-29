#!/usr/bin/env bash
set -euo pipefail
module=$(cd "$(dirname "$0")" && pwd)
cli=${TF_CLI:-terraform}
for cmd in "$cli" az psql jq; do command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 1; }; done
: "${ARM_SUBSCRIPTION_ID:?Set the target subscription ID}"
inputs=${1:-instance.tfvars.json}
if [[ $# -gt 2 ]]; then echo "Usage: install.sh [instance.tfvars.json [environment.tfvars.json]]" >&2; exit 2; fi
if [[ ! -f $inputs ]]; then
  [[ $inputs == *.tfvars.json ]] || { echo "New input files require the .tfvars.json suffix" >&2; exit 2; }
  echo "Configure the Instance in subscription $ARM_SUBSCRIPTION_ID."
  read -rp 'Globally unique Instance name: ' name
  read -rp 'Resource group: ' group
  read -rp 'Azure region (for example eastus): ' location
  read -rp 'VNet ARM resource ID: ' vnet
  read -rp 'Delegated Container Apps subnet name: ' subnet
  read -rp 'Private endpoint subnet name: ' endpoints
  network=$(az network vnet show --ids "$vnet" -o json)
  prefix=$(jq -er --arg name "$subnet" '.subnets[] | select(.name==$name) | .addressPrefix // .addressPrefixes[0]' <<<"$network")
  dns=$(jq -c '.dhcpOptions.dnsServers | if length>0 then . else ["168.63.129.16"] end' <<<"$network")
  read -rp 'Access contact shown on sign-in: ' contact
  read -rp 'Database administrator Entra principal name: ' admin
  read -rp 'Database administrator Entra object ID: ' oid
  read -rp 'Database administrator type (User, Group or ServicePrincipal): ' kind
  read -rp 'Public ingress IPv4 CIDRs (comma separated, blank for private): ' cidrs
  read -rp 'Role definition scope (blank for tenant root management group): ' scope
  image=
  if [[ ! -f $module/release.auto.tfvars.json ]]; then
    read -rp 'Release GHCR image including @sha256 digest: ' image
  fi
  # Refuse to replace a file created by a concurrent installer.
  (set -C; jq -n --arg name "$name" --arg group "$group" --arg location "$location" \
    --arg vnet "$vnet" --arg subnet "$subnet" --arg endpoints "$endpoints" --arg prefix "$prefix" \
    --arg admin "$admin" --arg oid "$oid" --arg kind "$kind" --arg contact "$contact" \
    --arg cidrs "$cidrs" --arg image "$image" --arg scope "$scope" --argjson dns "$dns" \
    '{name:$name,resource_group_name:$group,location:$location,vnet_id:$vnet,
      container_subnet_id:($vnet+"/subnets/"+$subnet),endpoint_subnet_id:($vnet+"/subnets/"+$endpoints),
      container_subnet_prefix:$prefix,dns_servers:$dns,access_contact:$contact,
      database_admin:{name:$admin,object_id:$oid,type:$kind},
      public_ingress_cidrs:($cidrs|split(",")|map(gsub("^ +| +$";"")|select(length>0)))}
      + (if $scope!="" then {role_definition_scope:$scope} else {} end)
      + (if $image!="" then {image:$image} else {} end)' > "$inputs")
fi
inputs=$(realpath -e "$inputs")
echo "Using $inputs. Review the plan and confirm the target subscription before applying."
"$cli" -chdir="$module" init -input=false
"$cli" -chdir="$module" apply -parallelism=1 -var-file="$inputs"
handoff="${inputs}.access.tfvars.json"
temporary=$(mktemp "${handoff}.XXXXXX")
trap 'rm -f "$temporary"' EXIT
"$cli" -chdir="$module" output -json | jq -e '{tool_principal_id:.tool_principal_id.value,role_definition_ids:.role_definition_ids.value} | select(.tool_principal_id != null and (.role_definition_ids|length)==4)' > "$temporary"
mv "$temporary" "$handoff"
echo "Environment owner handoff: $handoff"
if [[ $# == 2 ]]; then bash "$module/access.sh" "$handoff" "$2"; fi
