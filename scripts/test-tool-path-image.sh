#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/test-tool-path-image.sh RELEASE_IMAGE [PREVIOUS_IMAGE] [versions|setup|selected-flow|inbox]}
previous=${2:-}
fixture_args=()
case "${3:-versions}" in
  versions)
    fixture=--versions
    port=18084
    spec=versions.spec.ts
    title='publishes a described Change set'
    ;;
  setup)
    fixture=--admin-setup
    port=18088
    spec=admin-setup.spec.ts
    title='completes Setup steps'
    ;;
  selected-flow)
    fixture=--settings
    fixture_args=(--flow-helpers)
    port=18102
    spec=selected-flow.spec.ts
    title='.*'
    ;;
  inbox)
    fixture=--inbox
    port=18108
    spec=inbox.spec.ts
    if [[ -z "${NSGFW_INBOX_CASE:-}" ]]; then
      NSGFW_INBOX_CASE='uses the EN and DE Inbox' bash "$0" "$image" "$previous" inbox
      NSGFW_INBOX_CASE='handles rejection, resubmission' bash "$0" "$image" "$previous" inbox
      exit 0
    fi
    title=$NSGFW_INBOX_CASE
    if [[ "$title" == 'handles rejection, resubmission' ]]; then
      fixture_args=(--inbox-review)
    fi
    ;;
  *) echo "Expected versions, setup, selected-flow or inbox" >&2; exit 1 ;;
esac
cd "$(dirname "$0")/.."
# Docker receives native bind paths from Node, including on Windows with Git Bash.
export MSYS_NO_PATHCONV=1
fixtures=$(node -p "require('node:path').resolve('e2e')")
probe=$(node -p "require('node:path').resolve('scripts/test-recovery-probe.ts')")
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

grants_dir=$(node -p "require('node:path').resolve('scripts')")
db=$(docker run -d --network none --mount "type=bind,src=$grants_dir,dst=/grants,readonly" -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)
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
  docker run --rm "${network[@]}" -e "DATABASE_URL=postgresql://postgres@127.0.0.1/${2:-postgres}" "$1" --role migrate
}
ledger() {
  docker exec "$db" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d "$1" -c "select $2 from kysely_migration order by timestamp, name"
}
if [[ -n "$previous" ]]; then
  docker exec "$db" createdb -U postgres nsgfw_target
  migrate_image "$image" nsgfw_target
  expected=$(ledger nsgfw_target name)

  migrate_image "$previous"
  before=$(ledger postgres name)
  original=$(ledger postgres "json_build_array(name, timestamp)")
  if [[ -z "$before" || "$expected"$'\n' != "$before"$'\n'* ]]; then
    echo "The prior migration ledger is not a prefix of the target ledger" >&2
    exit 1
  fi
fi
migrate_image "$image"
if [[ -n "$previous" ]]; then
  actual=$(ledger postgres name)
  upgraded=$(ledger postgres "json_build_array(name, timestamp)")
  if [[ "$actual" != "$expected" || "$upgraded"$'\n' != "$original"$'\n'* ]]; then
    echo "The upgrade changed prior ledger entries or differs from a fresh migration" >&2
    exit 1
  fi
fi
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -f /grants/test-image-roles.sql
docker exec -i "$db" psql -X -U postgres -v runtime_role=nsgfw_api < scripts/grant-drift-runtime.sql
docker exec -i "$db" psql -X -U postgres -v runtime_role=nsgfw_runtime -v drift_worker=true < scripts/grant-drift-runtime.sql
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -v runtime_role=nsgfw_api < scripts/grant-audit-runtime.sql
if [[ "$fixture" == --inbox ]]; then
  docker exec -i "$db" psql -X -U postgres -v api_role=nsgfw_api < scripts/grant-pgboss-health.sql
  [[ $(docker exec "$db" psql -XAt -v ON_ERROR_STOP=1 -U nsgfw_api -d postgres -c "
    select not rolsuper and not has_schema_privilege(current_user,'public','CREATE')
      and not has_column_privilege(current_user,'pgboss.job','data','SELECT')
    from pg_roles where rolname=current_user") == t ]]
fi
# The fixture imports the released server, packages and web bundle through the
# same relative paths as the local E2E. PostgreSQL and the fake IdP use loopback.
traffic_mount=()
if [[ "$spec" == selected-flow.spec.ts ]]; then
  traffic=$(node -p "require('node:path').resolve('packages/azure/test/traffic-fixture.ts')")
  traffic_mount=(--mount "type=bind,src=$traffic,dst=/tmp/traffic-fixture.ts,readonly")
fi
app=$(docker run -d "${network[@]}" --mount "$fixture_mount" ${traffic_mount[@]+"${traffic_mount[@]}"} --mount "type=bind,src=$probe,dst=/tmp/scripts/test-recovery-probe.ts,readonly" \
  -e DATABASE_URL=postgresql://postgres@127.0.0.1/postgres \
  -e NSGFW_FIXTURE_API_URL=postgresql://nsgfw_api@127.0.0.1/postgres \
  --entrypoint sh -w /tmp "$image" -ec '
    ln -s /app/apps apps
    if [ "${2:-}" = --flow-helpers ]; then
      mkdir -p packages/azure/test
      cp /tmp/traffic-fixture.ts packages/azure/test/traffic-fixture.ts
      for provider in /app/apps/server/node_modules/@nsgfw/*; do
        name=${provider##*/}
        [ "$name" = azure ] || ln -s "$provider" "packages/$name"
      done
      ln -s /app/apps/server/node_modules/@nsgfw/azure/dist packages/azure/dist
    else
      ln -s /app/apps/server/node_modules/@nsgfw packages
    fi
    exec node e2e/identity-server.ts "$@"' sh "$fixture" ${fixture_args[@]+"${fixture_args[@]}"})
await_fixture() {
  for _ in {1..60}; do
    if docker exec "$app" node -e 'fetch(process.argv[1]).then(r=>process.exitCode=Number(!r.ok))' "http://127.0.0.1:$port/api/session" 2>/dev/null; then return 0; fi
    [[ $(docker inspect -f '{{.State.Running}}' "$app") == true ]] || break
    sleep 1
  done
  echo "Packaged fixture did not become ready" >&2
  return 1
}
await_fixture
docker run --rm "${network[@]}" --mount "$fixture_mount" "${mounts[@]}" -e NSGFW_IMAGE_TEST=1 -e "SETTINGS_PORT=$port" -w /tmp "$runner" \
  node node_modules/playwright/cli.js test --config=e2e "$spec" \
  --grep "$title" --workers=1 --reporter=line --output=/tmp/results
