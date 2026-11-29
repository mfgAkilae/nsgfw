#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then echo "Usage: access.sh instance-access.tfvars.json environment.tfvars.json" >&2; exit 2; fi
module=$(cd "$(dirname "$0")/access" && pwd)
handoff=$(realpath -e "$1")
environment=$(realpath -e "$2")
# Give each Environment its own state, stable across changes to its inputs.
workspace=$(basename "$environment" .tfvars.json)
[[ $workspace =~ ^[a-zA-Z0-9_-]+$ && $workspace != default ]] || { echo "Use a unique Environment filename ending in .tfvars.json" >&2; exit 2; }
cli=${TF_CLI:-terraform}
"$cli" -chdir="$module" init -input=false
"$cli" -chdir="$module" workspace select -or-create "$workspace"
TF_WORKSPACE="$workspace" "$cli" -chdir="$module" apply -parallelism=1 -var-file="$handoff" -var-file="$environment"
