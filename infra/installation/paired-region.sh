#!/usr/bin/env bash
set -euo pipefail
az account list-locations --subscription "${ARM_SUBSCRIPTION_ID:?}" -o json |
  jq -ce --arg location "$1" '
    map(select(.name == $location)) |
    if length == 1 then {paired:(.[0].metadata.pairedRegion | length > 0 | tostring)}
    else error("Unknown Azure region") end'
