#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/test-image.sh IMAGE}
app=
db=$(docker run --detach --network none --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)

cleanup() {
  if [[ -n "$app" ]]; then
    docker logs "$app" >&2
    docker rm --force --volumes "$app" >/dev/null
  fi
  docker rm --force --volumes "$db" >/dev/null
}
trap cleanup EXIT

# The two containers share an isolated loopback interface. No ports are published.
options=(--network "container:$db" --env DATABASE_URL=postgresql://postgres@127.0.0.1/postgres)
for _ in {1..30}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null

echo "Checking that api refuses a database without the first migration"
app=$(docker run --detach "${options[@]}" "$image" --role api)
status=$(timeout 15 docker wait "$app")
[[ "$status" == 1 ]]
docker logs "$app" 2>&1 | grep -Ei 'schema|migrat'
docker rm "$app" >/dev/null
app=

echo "Applying the migration"
docker run --rm "${options[@]}" "$image" --role migrate

# The serving processes run as a non-owner with no schema creation privileges.
docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
create role nsgfw_runtime login;
grant select on kysely_migration to nsgfw_runtime;
grant select, insert, update, delete on environment, environment_member, permission_check to nsgfw_runtime;
grant usage on schema pgboss to nsgfw_runtime;
grant select, insert, update, delete on all tables in schema pgboss to nsgfw_runtime;
grant usage on all sequences in schema pgboss to nsgfw_runtime;
insert into environment(id, tenant_id, name, scope, deployment_mode, nsg_pattern, resource_group_pattern, checked_at, next_check_at, inventory)
values(gen_random_uuid(), gen_random_uuid()::text, 'Fixture', jsonb_build_object('kind','subscriptions','subscriptionIds',jsonb_build_array(gen_random_uuid())), 'ARM','nsg-{subnet}','{vnetResourceGroup}',now(),now(),'verified');
SQL
options=(--network "container:$db" --env DATABASE_URL=postgresql://nsgfw_runtime@127.0.0.1/postgres)

for role in all api worker; do
  echo "Checking image role $role"
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -c "update environment set inventory='verified', next_check_at=now()" >/dev/null
  app=$(docker run --detach "${options[@]}" "$image" --role "$role")
  for _ in {1..30}; do
    if docker exec "$app" node -e 'fetch("http://127.0.0.1:8081/readyz").then(r => process.exitCode = r.status === 200 ? 0 : 1)' 2>/dev/null; then break; fi
    sleep 1
  done
  docker exec "$app" node --input-type=module -e '
    import assert from "node:assert/strict";
    for (const path of ["/livez", "/readyz"]) {
      const response = await fetch("http://127.0.0.1:8081" + path);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "");
    }
    assert.equal((await fetch("http://127.0.0.1:8081/")).status, 404);
    if (process.argv[1] === "worker") {
      await assert.rejects(fetch("http://127.0.0.1:8080/"), error => error.cause?.code === "ECONNREFUSED");
    } else {
      const response = await fetch("http://127.0.0.1:8080/");
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/html/);
    }
  ' "$role"
  if [[ "$role" != api ]]; then
    # With no Tool credential configured, real worker dispatch persists unknown actions without contacting Azure.
    check="select count(*) from permission_check c join environment e on e.id=c.environment_id where e.inventory='unreadable' and next_check_at>now() and cardinality(c.missing)=0 and cardinality(c.unverified)>0"
    for _ in {1..20}; do
      [[ $(docker exec "$db" psql -U postgres -Atc "$check") == 2 ]] && break
      sleep 1
    done
    [[ $(docker exec "$db" psql -U postgres -Atc "$check") == 2 ]]
  else
    [[ $(docker exec "$db" psql -U postgres -Atc "select inventory from environment") == verified ]]
  fi
  docker stop "$app" >/dev/null
  docker rm "$app" >/dev/null
  app=
done
