#!/usr/bin/env bash
set -euo pipefail
# Pin every request to the job's subscription, independent of CLI defaults.
if [[ ! $JOB_ID =~ ^/subscriptions/([^/]+)/resourceGroups/([^/]+)/providers/Microsoft.App/jobs/([^/]+)$ ]]; then
  echo "Invalid Container Apps job resource ID" >&2
  exit 1
fi
job=(--subscription "${BASH_REMATCH[1]}" --resource-group "${BASH_REMATCH[2]}" --name "${BASH_REMATCH[3]}")
execution=$(az containerapp job start "${job[@]}" --query name -o tsv)
[[ -n $execution ]] || { echo "Azure returned no execution name" >&2; exit 1; }
for ((attempt=0; attempt<120; attempt++)); do
  result=$(az containerapp job execution show "${job[@]}" --job-execution-name "$execution" -o json)
  status=$(jq -er '.properties.status' <<<"$result")
  case "$status" in
    Succeeded)
      jq -e '
        .properties.template.containers | length == 1 and (.[0] |
          .name == "migrate" and .image == env.EXPECTED_IMAGE and
          (.command == null or .command == [] or .command == ["node","apps/server/dist/index.js"]) and
          .args == ["--role","migrate"] and
          ([.env[] | select(.name=="DATABASE_URL").value] == [env.EXPECTED_DATABASE]) and
          ([.env[] | select(.name=="NSGFW_DATABASE_GENERATION").value] == [env.EXPECTED_GENERATION]))
      ' <<<"$result" >/dev/null
      echo "Migration execution $execution succeeded for $EXPECTED_IMAGE"
      exit 0 ;;
    Processing|Running|Pending) sleep 5 ;;
    *) echo "Migration execution $execution ended with status $status" >&2; exit 1 ;;
  esac
done
echo "Timed out waiting for migration execution $execution" >&2
exit 1
