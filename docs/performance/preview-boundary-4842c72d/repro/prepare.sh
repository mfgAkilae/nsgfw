#!/bin/bash
set -euo pipefail
r=$(cd "$(dirname "$0")" && pwd)
b=apps/server/dist/bench
mkdir -p "$b"
git show 6c92c41e:apps/server/bench/estate.mjs > "$b/estate.mjs"
git show 6c92c41e:apps/server/bench/statements.mjs > "$b/statements.mjs"
git show 6c92c41e:apps/server/bench/progress.mjs > "$b/progress.mjs"
git show d62d5302:docs/performance/windows-128/setup.mjs | sed -e '/^assert.equal(process.env.DATABASE_URL,/d' -e '/^requireLimits();/d' > "$b/setup.mjs"
sed 's|../dist/http.js|../http.js|' docs/performance/preview-pool-repro/diagnostic-api.mjs > "$b/api.mjs"
patch -s -o "$b/native.mjs" docs/performance/preview-pool-repro/focused-client.mjs < docs/performance/preview-positive-debffec/native-client.patch
for size in 200 201; do sed "s/^const sizes = \\[1\\];$/const sizes = [$size];/" "$b/native.mjs" > "$b/client-$size.mjs"; done
cp docs/performance/preview-positive-debffec/verify.mjs "$b/verify.mjs"
git show 0794d928:docs/performance/preview-rule-validation-4842c72d/instrument.py > "$r/instrument.py"
cp "$r/details.mjs" "$b"
cd "$b"
shasum -a 256 -c <<'HASH'
199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668  native.mjs
d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297  estate.mjs
42f07287bbdb806b265935f07e3c9a7c0125bd44a6e1e3dc33faeb3251ac1f1a  client-200.mjs
42338d25130755fcd30b64f2cfafc5a4b6a25334ec0987557078e78625ea4311  client-201.mjs
HASH
shasum -a 256 *.mjs "$r/instrument.py" | sed "s|$r/||" > "$r/inputs.sha256"
