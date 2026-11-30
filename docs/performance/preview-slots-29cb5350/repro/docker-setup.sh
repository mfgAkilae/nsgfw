#!/bin/bash
# Checkout for the capped arms below $HOME, which Colima mounts at the same
# path. Usage: docker-setup.sh REPO COMMIT DIR LOGDIR
set -euo pipefail
repo=$1 commit=$2 dir=$3 log=$4
r=$(cd "$(dirname "$0")" && pwd)
git -C "$repo" worktree add --detach "$dir" "$commit"
cd "$dir"
bash "$r/build.sh" "$log"
bash "$r/prepare.sh" "$r" "$repo"
bash "$r/prepare-external.sh"
