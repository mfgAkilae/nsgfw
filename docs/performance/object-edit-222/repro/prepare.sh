#!/bin/bash
# Install the issue 222 wave into the current checkout's dist: the issue 209
# scenario plus object-client.mjs and object-editor.mjs. $1 is this repro
# directory, $2 the product repository that holds the #128 harness commits.
# Run after `pnpm build`.
set -euo pipefail
r=$(cd "$1" && pwd)
bash "$r/../../member-steps-209/repro/prepare.sh" "$r/../../member-steps-209/repro" "$2"
cp "$r"/object-client.mjs "$r"/object-editor.mjs "$r"/object-probe.mjs apps/server/dist/bench/
