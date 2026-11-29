#!/usr/bin/env bash
set -euo pipefail
module=$(cd "$(dirname "$0")/.." && pwd)
export EXPECTED_GENERATION=first EXPECTED_DATABASE=fixture
export JOB_ID=/subscriptions/sub/resourceGroups/group/providers/Microsoft.App/jobs/migrate
export EXPECTED_IMAGE=ghcr.io/example/app@sha256:$(printf '1%.0s' {1..64})
az() {
  case "$*" in
    'containerapp job start --subscription sub --resource-group group --name migrate --query name -o tsv') echo run-42 ;;
    'containerapp job execution show --subscription sub --resource-group group --name migrate --job-execution-name run-42 -o json')
      jq -n --arg status "$STATUS" --arg image "$IMAGE" '{properties:{status:$status,template:{containers:[{
        image:$image,name:"migrate",command:((env.FIXTURE_COMMAND // "null") | fromjson),
        args:((env.FIXTURE_ARGS // "[\"--role\",\"migrate\"]") | fromjson),
        env:[{name:"DATABASE_URL",value:(env.FIXTURE_DB // env.EXPECTED_DATABASE)},{name:"NSGFW_DATABASE_GENERATION",value:env.EXPECTED_GENERATION}]
      }]}}}' ;;
    *) return 2 ;;
  esac
}
export -f az
STATUS=Succeeded IMAGE="$EXPECTED_IMAGE" bash "$module/wait.sh"
if STATUS=Failed IMAGE="$EXPECTED_IMAGE" bash "$module/wait.sh"; then exit 1; fi
if STATUS=Succeeded IMAGE="older" bash "$module/wait.sh"; then exit 1; fi
if STATUS=Succeeded IMAGE="$EXPECTED_IMAGE" FIXTURE_DB=other bash "$module/wait.sh"; then exit 1; fi
STATUS=Succeeded IMAGE="$EXPECTED_IMAGE" FIXTURE_COMMAND='["node","apps/server/dist/index.js"]' bash "$module/wait.sh"
if STATUS=Succeeded IMAGE="$EXPECTED_IMAGE" FIXTURE_COMMAND='["node","--version"]' bash "$module/wait.sh"; then exit 1; fi
if STATUS=Succeeded IMAGE="$EXPECTED_IMAGE" FIXTURE_ARGS='null' bash "$module/wait.sh"; then exit 1; fi
if STATUS=Succeeded IMAGE="$EXPECTED_IMAGE" FIXTURE_ARGS='["--role","all"]' bash "$module/wait.sh"; then exit 1; fi
