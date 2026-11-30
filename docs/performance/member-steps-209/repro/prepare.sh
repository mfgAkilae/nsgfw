#!/bin/bash
# Install the issue 209 member-move scenario into the current checkout's
# dist, next to the pinned #128 estate helpers and diagnostic API.
# $1 is this repro directory, $2 the product repository that holds the
# #128 harness commits (6c92c41e, 4842c72d). Run after `pnpm build`.
set -euo pipefail
r=$(cd "$1" && pwd) repo=$2
b=apps/server/dist/bench
mkdir -p "$b"
g() { git -C "$repo" show "$1"; }
g 6c92c41e:apps/server/bench/estate.mjs > "$b/estate.mjs"
# The #128 diagnostic API, with the slot count passed as the server's
# startup configuration does (as preview-slots-29cb5350/repro/prepare.sh).
g 4842c72d:docs/performance/preview-pool-repro/diagnostic-api.mjs |
  sed -e 's#"../dist/http.js"#"../http.js"#' \
    -e 's#^  accessContact: "",$#  accessContact: "",\n  ...(process.env.NSGFW_PREVIEW_WORKERS \&\& { previewWorkers: Number(process.env.NSGFW_PREVIEW_WORKERS) }),#' \
    > "$b/api.mjs"
grep -q previewWorkers "$b/api.mjs"
cp "$r"/member-estate.mjs "$r"/member-setup.mjs "$r"/member-editor.mjs "$r"/member-client.mjs "$b/"
(cd "$b" && if command -v shasum > /dev/null; then shasum -a 256 -c; else sha256sum -c; fi) <<'HASH'
d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297  estate.mjs
HASH
