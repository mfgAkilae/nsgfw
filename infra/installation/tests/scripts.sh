#!/usr/bin/env bash
set -euo pipefail
module=$(cd "$(dirname "$0")/.." && pwd)
# Only exported shell fixtures are visible to the script in place of Azure/psql.
export MIGRATOR_OID=migration-fixture TOOL_OID=tool-fixture
export ARM_SUBSCRIPTION_ID=subscription-fixture
az() {
  case "$*" in
    'account get-access-token --resource-type oss-rdbms --query accessToken -o tsv') echo fixture ;;
    'account list-locations --subscription subscription-fixture -o json')
      echo '[{"name":"paired","metadata":{"pairedRegion":[{"name":"peer"}]}},{"name":"solo","metadata":{}}]' ;;
    *) return 2 ;;
  esac
}
psql() {
  [[ $PGPASSWORD == fixture ]] || return 1
  if [[ $* == *'combined_role='* ]]; then
    [[ $PGOPTIONS == '-c role=nsgfw_migrator' ]] || return 1
    while (($#)); do
      if [[ $1 == -f ]]; then shift; [[ -s $1 ]] || return 1; fi
      shift
    done
  else
    local sql
    sql=$(cat)
    [[ $sql == *pgaadauth_create_principal_with_oid* && $sql == *'GRANT CREATE ON SCHEMA public TO nsgfw_migrator'* ]]
  fi
}
export -f az psql
bash "$module/database.sh" logins
bash "$module/database.sh" grants
[[ $(bash "$module/paired-region.sh" paired | jq -r .paired) == true ]]
[[ $(bash "$module/paired-region.sh" solo | jq -r .paired) == false ]]

# Azure or another resource sets these attributes after the first apply. The
# mocked plans start from an empty state and cannot show that the next apply
# would clear them again.
while read -r file type name attribute; do
  sed -n "/^resource \"$type\" \"$name\" {\$/,/^}\$/p" "$module/$file" |
    grep -Eq "^ +(lifecycle [{] )?ignore_changes += \\[$attribute\\]" ||
    { echo "$type.$name must ignore changes of $attribute" >&2; exit 1; }
done <<'ASSIGNED'
main.tf azurerm_postgresql_flexible_server instance zone
main.tf azurerm_postgresql_flexible_server restored zone
identity.tf azuread_application instance identifier_uris
ASSIGNED

# Complete the interactive installer with a local CLI and an in-memory VNet.
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
az() {
  [[ $1 == network && $2 == vnet && $3 == show ]] || return 2
  echo '{"subnets":[{"name":"apps","addressPrefix":"10.0.0.0/24"}],"dhcpOptions":{"dnsServers":[]}}'
}
terraform() {
  case "$2" in
    output) echo '{"tool_principal_id":{"value":"fixture-tool"},"role_definition_ids":{"value":{"Reader":"r","Writer":"w","ASG Writer":"a","Flow Reader":"f"}}}' ;;
    init) [[ $3 == -input=false ]] ;;
    apply) [[ $3 == -parallelism=1 && $4 == "-var-file=$scratch/instance.tfvars.json" ]] ;;
    *) return 2 ;;
  esac
}
export scratch TF_CLI=terraform
export -f az terraform
bash "$module/install.sh" "$scratch/instance.tfvars.json" <<'ANSWERS'
fixture
fixture-group
eastus
/fixture/vnet
apps
private
operator@example.invalid
operator
00000000-0000-0000-0000-000000000001
User


ghcr.io/example/app@sha256:1111111111111111111111111111111111111111111111111111111111111111
ANSWERS
jq -e '.public_ingress_cidrs == [] and .container_subnet_prefix == "10.0.0.0/24" and .dns_servers == ["168.63.129.16"]' "$scratch/instance.tfvars.json" >/dev/null
terraform() {
  case "$2" in
    init) return 0 ;;
    workspace) [[ $3 == select && $4 == -or-create && $5 == production ]] ;;
    apply) [[ $TF_WORKSPACE == production && $4 == "-var-file=$scratch/instance.tfvars.json.access.tfvars.json" && $5 == "-var-file=$scratch/production.tfvars.json" ]] ;;
    *) return 2 ;;
  esac
}
export -f terraform
echo '{"environment":{"environment_scopes":["/subscriptions/fixture"]}}' > "$scratch/production.tfvars.json"
bash "$module/access.sh" "$scratch/instance.tfvars.json.access.tfvars.json" "$scratch/production.tfvars.json"

# Preserve the independent snapshot on refusal, expose only a checked plan.
terraform() {
  case "$2" in
    state) echo '{"version":4,"lineage":"fixture","serial":7,"resources":[{"mode":"managed","type":"azurerm_postgresql_flexible_server","instances":[{"attributes":{"id":"source"}}]}]}' ;;
    plan) touch "${4#-out=}" ;;
    show) jq -n --arg action "$ACTION" '{resource_changes:[
      {type:"azurerm_postgresql_flexible_server",change:{actions:[$action]}},
      {type:"azurerm_postgresql_flexible_server",change:{actions:["create"],after:{name:"second",create_mode:"PointInTimeRestore",source_server_id:"source"}}}]}' ;;
    *) return 2 ;;
  esac
}
export -f terraform
echo '{"restore":{"new_name":"second","source_server_id":"source"}}' > "$scratch/restore.tfvars.json"
ACTION=no-op bash "$module/plan-restore.sh" "$scratch/restore.tfvars.json" "$scratch/accepted"
(cd "$scratch/accepted" && sha256sum -c state.sha256 && test -f restore.plan)
if ACTION=delete bash "$module/plan-restore.sh" "$scratch/restore.tfvars.json" "$scratch/refused"; then exit 1; fi
[[ ! -e $scratch/refused/restore.plan && ! -e $scratch/refused/unchecked.plan ]]
