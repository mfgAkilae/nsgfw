#!/usr/bin/env bash
# Prepare a plan only. Run against the initialized Instance workspace.
set -euo pipefail
umask 077
if [[ $# != 2 ]]; then echo "Usage: plan-restore.sh instance.tfvars.json new-private-backup-directory" >&2; exit 2; fi
inputs=$(realpath -e "$1")
backup=$(realpath -m "$2")
mkdir -m 700 "$backup"
module=$(cd "$(dirname "$0")" && pwd)
cli=${TF_CLI:-terraform}
new=$(jq -er '.restore.new_name | select(length > 0)' "$inputs")
source=$(jq -er '.restore.source_server_id | select(length > 0)' "$inputs")
"$cli" -chdir="$module" state pull >"$backup/state.json"
jq -e --arg source "$source" '
  .version == 4 and (.lineage | length > 0) and (.serial | type == "number") and
  any(.resources[] | select(.mode == "managed" and .type == "azurerm_postgresql_flexible_server") | .instances[];
      (.attributes.id | ascii_downcase) == ($source | ascii_downcase))
' "$backup/state.json" >/dev/null
(cd "$backup" && sha256sum state.json > state.sha256 && sha256sum -c state.sha256)
trap 'rm -f "$backup/unchecked.plan"' EXIT
"$cli" -chdir="$module" plan -var-file="$inputs" -out="$backup/unchecked.plan"
"$cli" -chdir="$module" show -json "$backup/unchecked.plan" | jq -e --arg new "$new" --arg source "$source" '
  [.resource_changes[] | select(.type == "azurerm_postgresql_flexible_server")] as $db |
  all($db[]; (.change.actions | index("delete")) == null) and
  ([$db[] | select(.change.actions == ["create"] and .change.after.name == $new and
    .change.after.create_mode == "PointInTimeRestore" and .change.after.source_server_id == $source)] | length == 1)
' >/dev/null
mv "$backup/unchecked.plan" "$backup/restore.plan"
echo "Review the saved plan, check backup availability in Azure, then apply $backup/restore.plan in this workspace."
