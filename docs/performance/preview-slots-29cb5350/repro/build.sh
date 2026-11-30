#!/bin/bash
# Offline build of the checkout in the current directory. Logs go to $1.
set -euo pipefail
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
out=$1
export COREPACK_ENABLE_NETWORK=0
corepack pnpm install --offline --frozen-lockfile > "$out/install.log" 2>&1
corepack pnpm exec tsc -b > "$out/tsc.log" 2>&1
corepack pnpm --filter @nsgfw/web run bundle > "$out/bundle.log" 2>&1
git rev-parse HEAD
node -v
corepack pnpm -v
pg_ctl --version
