#!/bin/bash
set -euo pipefail
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH
root=$(cd "$(dirname "$0")" && pwd)
export COREPACK_ENABLE_NETWORK=0
corepack pnpm install --offline --frozen-lockfile > "$root/install.log" 2>&1
corepack pnpm exec tsc -b > "$root/tsc.log" 2>&1
corepack pnpm --filter @nsgfw/web run bundle > "$root/bundle.log" 2>&1
git rev-parse HEAD
node -v
corepack pnpm -v
pg_ctl --version
