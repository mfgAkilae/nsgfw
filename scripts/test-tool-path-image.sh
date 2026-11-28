#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/test-tool-path-image.sh RELEASE_IMAGE [PREVIOUS_IMAGE]}
previous=${2:-}
cd "$(dirname "$0")/.."
# Docker receives native bind paths from Node, including on Windows with Git Bash.
export MSYS_NO_PATHCONV=1
fixtures=$(node -p "require('node:path').resolve('e2e')")
package_dir() {
  node -p "require('node:path').dirname(require.resolve('$1/package.json', {paths: [require.resolve('@playwright/test'), require.resolve('playwright', {paths: [require.resolve('@playwright/test')]})]}))"
}
runner_version=$(node -p "require('@playwright/test/package.json').version")
runner="mcr.microsoft.com/playwright:v${runner_version}-noble"
fixture_mount="type=bind,src=$fixtures,dst=/tmp/e2e,readonly"
mounts=()
for package in @playwright/test playwright playwright-core; do
  mounts+=(--mount "type=bind,src=$(package_dir "$package"),dst=/tmp/node_modules/$package,readonly")
done

db=$(docker run -d --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)
app=
cleanup() {
  if [[ -n "$app" ]]; then
    if [[ $1 != 0 ]]; then docker logs "$app" >&2; fi
    docker rm -fv "$app" >/dev/null
  fi
  docker rm -fv "$db" >/dev/null
}
trap 'cleanup $?' EXIT
network=(--network "container:$db")
for _ in {1..30}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
migrate_image() {
  docker run --rm "${network[@]}" -e DATABASE_URL=postgresql://postgres@127.0.0.1/postgres "$1" --role migrate
}
ledger() {
  docker exec "$db" psql -XAt -U postgres -c 'select name from kysely_migration order by name'
}
if [[ -n "$previous" ]]; then
  migrate_image "$previous"
  before=$(ledger)
  case "${before##*$'\n'}" in
    015c-bearer-refresh) expected="$before"$'\n016-retired-vnet-scopes\n016b-retired-scope-read\n017-tool-paths' ;;
    016b-retired-scope-read) expected="$before"$'\n017-tool-paths' ;;
    017-tool-paths) expected="$before" ;;
    *) echo "Unexpected prior migration ledger" >&2; exit 1 ;;
  esac
fi
migrate_image "$image"
if [[ -n "$previous" ]]; then
  [[ $(ledger) == "$expected"$'\n017a-deployment-reads\n017b-deployment-recovery' ]]
fi
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres < scripts/test-image-roles.sql
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -v runtime_role=nsgfw_api < scripts/grant-audit-runtime.sql
# The fixture imports the released server, packages and web bundle through the
# same relative paths as the local E2E. PostgreSQL and the fake IdP use loopback.
app=$(docker run -d "${network[@]}" --mount "$fixture_mount" \
  -e DATABASE_URL=postgresql://postgres@127.0.0.1/postgres \
  -e NSGFW_FIXTURE_API_URL=postgresql://nsgfw_api@127.0.0.1/postgres \
  --entrypoint sh -w /tmp "$image" -ec '
    ln -s /app/apps apps
    ln -s /app/apps/server/node_modules/@nsgfw packages
    exec node e2e/identity-server.ts --versions')
await_fixture() {
  for _ in {1..60}; do
    if docker exec "$app" node -e 'fetch("http://127.0.0.1:18084/api/session").then(r=>process.exitCode=Number(!r.ok))' 2>/dev/null; then return 0; fi
    [[ $(docker inspect -f '{{.State.Running}}' "$app") == true ]] || break
    sleep 1
  done
  echo "Packaged fixture did not become ready" >&2
  return 1
}
await_fixture
docker run --rm "${network[@]}" --mount "$fixture_mount" "${mounts[@]}" -w /tmp "$runner" \
  node node_modules/playwright/cli.js test --config=e2e versions.spec.ts \
  --grep 'publishes a described Change set' --workers=1 --reporter=line --output=/tmp/results
