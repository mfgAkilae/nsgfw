#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/test-image.sh IMAGE}
script_dir=$(cd "$(dirname "$0")" && pwd)
app=
peer=
db=$(docker run --detach --network none --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)

cleanup() {
  if [[ -n "$peer" ]]; then
    docker logs "$peer" >&2
    docker rm --force --volumes "$peer" >/dev/null
  fi
  if [[ -n "$app" ]]; then
    docker logs "$app" >&2
    docker rm --force --volumes "$app" >/dev/null
  fi
  docker rm --force --volumes "$db" >/dev/null
}
trap cleanup EXIT

sql() {
  docker exec "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -qAtc "$1"
}

await_sql() {
  local query=$1 expected=$2 seconds=$3 i
  for ((i=0; i<seconds; i++)); do
    [[ $(sql "$query") == "$expected" ]] && return 0
    sleep 1
  done
  echo "Timed out waiting for $expected from $query" >&2
  return 1
}

await_ready() {
  local container=$1 port=$2
  for _ in {1..30}; do
    if docker exec "$container" node -e 'fetch("http://127.0.0.1:" + process.argv[1] + "/readyz").then(r => process.exitCode = r.status === 200 ? 0 : 1)' "$port" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "Timed out waiting for /readyz on port $port" >&2
  return 1
}

# The containers share an isolated loopback interface. No ports are published.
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
sql 'create role nsgfw_migrate login'
sql 'grant create on database postgres to nsgfw_migrate'
sql 'grant create on schema public to nsgfw_migrate'
options=(--network "container:$db" --env DATABASE_URL=postgresql://nsgfw_migrate@127.0.0.1/postgres)
docker run --rm "${options[@]}" "$image" --role migrate

# The serving processes run as a non-owner with no schema creation privileges.
docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
create role nsgfw_runtime login;
create role nsgfw_api login;
grant select on kysely_migration to nsgfw_runtime, nsgfw_api;
grant select, insert, update, delete on environment, environment_member, permission_check to nsgfw_runtime;
grant select, insert, update on azure_read_budget to nsgfw_runtime, nsgfw_api;
grant select, insert, update on network_observation to nsgfw_runtime;
grant select, update(complete, next_read_at) on network_observation to nsgfw_api;
grant select, insert, update, delete on preview_request to nsgfw_runtime, nsgfw_api;
grant select, insert on change_set_preview to nsgfw_runtime, nsgfw_api;
grant select, insert on internal_space_operation to nsgfw_runtime, nsgfw_api;
grant select on deployed_state, version_translation, rule_base_value, rule_operation, object_operation,
  change_set, current_change_set to nsgfw_runtime, nsgfw_api;
grant select, insert, update(language, theme, setup_hidden) on user_preferences to nsgfw_runtime, nsgfw_api;
grant select, insert, delete on auth_session, login_attempt to nsgfw_runtime, nsgfw_api;
grant update(idle_until,group_ids,group_checked_at) on auth_session to nsgfw_runtime, nsgfw_api;
grant select on service_tag_catalog to nsgfw_runtime, nsgfw_api;
grant insert on change_set, current_change_set to nsgfw_runtime, nsgfw_api;
grant update(discarded) on change_set to nsgfw_runtime, nsgfw_api;
grant select on environment, environment_member, permission_check to nsgfw_api;
grant update(nsg_pattern,resource_group_pattern,drift_poll_minutes,flush_connection,automatic_overwrite,hits_window_days,revision) on environment to nsgfw_api;
grant select,insert,update on instance_settings to nsgfw_runtime,nsgfw_api;
grant select on instance_approval_event to nsgfw_runtime,nsgfw_api;
grant select, insert on zone_operation, zone_pin_revision to nsgfw_runtime, nsgfw_api;
grant insert(environment_id,kind,resource_id,value) on deployed_state to nsgfw_api;
grant insert on deployed_state to nsgfw_runtime;
grant select, insert(environment_id,version) on arm_deployment to nsgfw_api, nsgfw_runtime;
grant select, insert, update on arm_write_budget to nsgfw_runtime;
grant update on arm_deployment to nsgfw_runtime;
grant select, insert, update on arm_resource_write to nsgfw_runtime;
grant select(environment_id,version,id,position,resource_id,kind,status,error,last_error,attempts,confirmed_at,dependencies,scopes,succeeded_at,due_at,retry_started_at,legacy_settle) on arm_resource_write to nsgfw_api;
grant select, insert, update on arm_environment_lease to nsgfw_runtime;
grant select, insert, delete on arm_deployment_retry to nsgfw_runtime;
grant select, insert on arm_deployment_retry to nsgfw_api;
grant select on nsgfw_instance to nsgfw_runtime;
grant update, delete on deployed_state to nsgfw_runtime;
do $$ begin
  if has_column_privilege('nsgfw_api','arm_deployment','status','UPDATE')
    or has_column_privilege('nsgfw_api','arm_deployment','status','INSERT')
    or has_column_privilege('nsgfw_api','deployed_state','arm_state','INSERT')
    or has_column_privilege('nsgfw_api','arm_resource_write','operation','SELECT')
    or has_column_privilege('nsgfw_api','arm_resource_write','target','SELECT')
    or has_table_privilege('nsgfw_api','arm_deployment_retry','DELETE')
    or has_table_privilege('nsgfw_api','arm_resource_write','UPDATE')
    or not has_column_privilege('nsgfw_runtime','arm_resource_write','confirmed_at','UPDATE')
    then raise exception 'ARM Deployment role boundary failed'; end if;
end $$;
grant select on access_scope to nsgfw_runtime, nsgfw_api;
grant select on auth_session, user_preferences to nsgfw_api;
grant update(idle_until) on auth_session to nsgfw_api;
grant select, insert, update, delete on scope_assignment to nsgfw_runtime, nsgfw_api;
grant select, insert, update on rebase_conflict to nsgfw_runtime, nsgfw_api;
grant select, insert on superseded_operation to nsgfw_runtime, nsgfw_api;
grant insert, delete on rule_operation, object_operation to nsgfw_runtime, nsgfw_api;
grant delete on zone_operation, zone_pin_revision to nsgfw_runtime, nsgfw_api;
grant update(base_version,revision,rebase_positions) on change_set to nsgfw_runtime, nsgfw_api;
grant update(set_id,token) on current_change_set to nsgfw_runtime, nsgfw_api;
grant select on legacy_version_translation, version_fact, version_commit, rule_base_version,
  instance_commit_policy to nsgfw_runtime, nsgfw_api;
grant insert on version_commit, rule_base_version, version_fact, rule_base_value,
  instance_approval_event to nsgfw_api, nsgfw_runtime;
grant update (end_version) on version_fact, rule_base_value to nsgfw_api, nsgfw_runtime;
grant update (approval_level) on instance_commit_policy to nsgfw_api, nsgfw_runtime;
grant select, insert on rule_expiry_action, rule_expiry_notice to nsgfw_runtime;
grant select, insert, update on admin_tool_paths to nsgfw_runtime, nsgfw_api;
grant select on rule_expiry_action, rule_expiry_notice to nsgfw_api;
grant insert on user_preferences, change_set, rule_operation to nsgfw_runtime;
grant update(owner_id, base_version, revision) on change_set to nsgfw_runtime, nsgfw_api;
grant insert(tenant_id, owner_id, set_id), update(set_id, token) on current_change_set to nsgfw_runtime, nsgfw_api;
-- Upgrade fixture: earlier installations granted these control privileges.
grant update on pgboss.version to nsgfw_runtime;
grant insert on pgboss.bam to nsgfw_runtime;
revoke execute on all functions in schema pgboss from public;
insert into environment(id, tenant_id, name, scope, deployment_mode, nsg_pattern, resource_group_pattern, checked_at, next_check_at, inventory)
values(gen_random_uuid(), gen_random_uuid()::text, 'Fixture', jsonb_build_object('kind','subscriptions','subscriptionIds',jsonb_build_array(gen_random_uuid())), 'ARM','nsg-{subnet}','{vnetResourceGroup}',now(),now(),'verified');
SQL
for audit_role in nsgfw_api nsgfw_runtime; do
  audit_worker=false
  if [[ "$audit_role" == nsgfw_runtime ]]; then audit_worker=true; fi
  docker exec -i "$db" psql -X -d postgres -U nsgfw_migrate -v runtime_role="$audit_role" -v audit_worker="$audit_worker" < "$script_dir/grant-audit-runtime.sql"
done
apply_queue_grants() {
  docker exec -i "$db" psql -X -d postgres -U nsgfw_migrate -v runtime_role=nsgfw_runtime < "$script_dir/grant-pgboss-runtime.sql"
}
apply_queue_grants
[[ $(sql "select has_column_privilege('nsgfw_api','audit_verification','request_id','update')
  and not has_any_column_privilege('nsgfw_api','audit_entry','update')
  and not has_column_privilege('nsgfw_api','audit_verification','checked_at','update')") == t ]]
echo "Checking that an added dedicated partition requires a grant review"
sql "select pgboss.create_queue('partition-fixture','{\"policy\":\"standard\",\"partition\":true}')"
if partition_error=$(apply_queue_grants 2>&1); then exit 1; fi
[[ "$partition_error" == *"Review worker grants for dedicated pg-boss job partitions"* ]]
sql "select pgboss.delete_queue('partition-fixture')"
docker exec -i "$db" psql -X -d postgres -U nsgfw_runtime < "$script_dir/test-pgboss-runtime.sql"

for role in all api worker; do
  echo "Checking image role $role"
  login=nsgfw_runtime
  if [[ "$role" == api ]]; then login=nsgfw_api; fi
  options=(--network "container:$db" --env "DATABASE_URL=postgresql://$login@127.0.0.1/postgres")
  if [[ "$role" == api ]]; then
    options+=(--env PUBLIC_ORIGIN=https://console.example.test --env ACCESS_CONTACT=fixture
      --env ENTRA_TENANT_ID=00000000-0000-4000-8000-000000000098
      --env ENTRA_CLIENT_ID=00000000-0000-4000-8000-000000000001
      --env ENTRA_MANAGED_IDENTITY_CLIENT_ID=00000000-0000-4000-8000-000000000002
      --env 'NSGFW_TOOL_PATHS=[{"source":{"address":"192.0.2.1"},"destination":{"address":"198.51.100.53"},"protocol":"udp","port":53}]')
  fi
  started=$(sql "select clock_timestamp()")
  sql "update environment set inventory='verified', next_check_at=now()"
  sql "update network_observation set next_read_at=now()"
  app=$(docker run --detach "${options[@]}" "$image" --role "$role")
  await_ready "$app" 8081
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
    await_sql "select count(*) from audit_verification where checked_at is not null and broken_id is null" 1 30
    # With no Tool credential configured, real worker dispatch persists unknown actions without contacting Azure.
    check="select count(*) from permission_check c join environment e on e.id=c.environment_id where e.inventory='unreadable' and next_check_at>now() and cardinality(c.missing)=0 and cardinality(c.unverified)>0"
    await_sql "$check" 2 20
    # Permission renewal can invalidate a read after the startup sweep. The
    # next minute's scheduled sweep must run it under this role's worker.
    await_sql "select count(*) from network_observation where not complete
      and attempted_at >= '$started' and next_read_at between attempted_at + interval '4 minutes 59 seconds'
      and attempted_at + interval '5 minutes 1 second'" 1 100
  else
    echo "Checking deployed and admin Tool paths through the restricted API"
    docker exec -i --workdir /app/apps/server "$app" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { openDatabase, replaceSession } from "@nsgfw/db";

const admin = openDatabase("postgresql://postgres@127.0.0.1/postgres", "migrate");
const url = "http://127.0.0.1:8080/api/instance/tool-paths";
const cookie = randomBytes(32).toString("base64url");
try {
  await replaceSession(admin, undefined, {
    session_hash: createHash("sha256").update(cookie).digest("base64url"),
    tenant_id: process.env.ENTRA_TENANT_ID, object_id: randomUUID(),
    display_name: "Image fixture", instance_admin: true,
  }, []);
  const headers = { cookie: "__Host-nsgfw-session=" + cookie, origin: process.env.PUBLIC_ORIGIN, "content-type": "application/json" };
  assert.equal((await fetch(url)).status, 401);
  const deployment = JSON.parse(process.env.NSGFW_TOOL_PATHS);
  const start = await fetch(url, { headers });
  assert.equal(start.status, 200);
  assert.deepEqual(await start.json(), { deployment, ownSubnetIds: [], revision: 0, additions: [] });
  const extra = { ...deployment[0], port: 443, protocol: "tcp" };
  const update = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ revision: 0, additions: [extra] }) });
  assert.equal(update.status, 200, await update.text());
  assert.deepEqual(await (await fetch(url, {headers})).json(), { deployment, ownSubnetIds: [], revision: 1, additions: [extra] });
} finally {
  await admin.destroy();
}
JS
    [[ $(sql "select inventory from environment") == verified ]]
    [[ $(sql "select count(*) from network_observation where attempted_at >= '$started'") == 0 ]]
  fi
  if [[ "$role" == worker ]]; then
    echo "Checking two workers, scheduled renewal, retention and retry"
    peer=$(docker run --detach "${options[@]}" --env HEALTH_PORT=8082 "$image" --role worker)
    await_ready "$peer" 8082
    await_sql 'select count(*) from pgboss.instance where supervise and stopped_on is null' 2 30
    # Wait until both startup sends have settled, then make the Environment due.
    # The next completed job must come from the schedule with neither worker restarting.
    await_sql "select count(*) from pgboss.job where name='environment-permissions' and state < 'completed'" 0 30
    prior=$(sql "select coalesce(last_job_id::text, '') from pgboss.schedule where name='environment-permissions'")
    sql "update environment set inventory='verified', next_check_at=now()"
    await_sql "select count(*) from pgboss.schedule s join pgboss.job j on (j.name,j.id)=(s.name,s.last_job_id)
      where j.state='completed' and j.name='environment-permissions' and j.id::text <> '$prior'
      and exists (select from environment where inventory='unreadable' and
        next_check_at between checked_at + interval '23 hours 59 minutes' and checked_at + interval '24 hours 1 minute')" 1 100

    # Model a lost worker and a completed job past retention. The supervisor
    # expires the active attempt, a worker runs its retry, and retention purges the old job.
    retry=$(sql "insert into pgboss.job (name, policy, singleton_key, state, started_on, expire_seconds, retry_limit, retry_delay)
      select name, policy, 'retry-fixture', 'active', now()-interval '2 hours', expire_seconds, retry_limit, retry_delay
      from pgboss.queue where name='environment-permissions' returning id")
    expired=$(sql "insert into pgboss.job (name, state, completed_on, deletion_seconds)
      values ('environment-permissions','completed',now()-interval '2 days',1) returning id")
    sql "update pgboss.queue set maintain_on=null where name='environment-permissions'"
    await_sql "select count(*) from pgboss.job where id='$retry' and state='completed' and retry_count=1" 1 150
    await_sql "select count(*) from pgboss.job where id='$expired'" 0 80
    docker stop "$peer" >/dev/null
    if docker logs "$peer" 2>&1 | grep -F 'PostgreSQL job queue unavailable.'; then exit 1; fi
    docker rm "$peer" >/dev/null
    peer=
  fi
  docker stop "$app" >/dev/null
  if docker logs "$app" 2>&1 | grep -F 'PostgreSQL job queue unavailable.'; then exit 1; fi
  docker rm "$app" >/dev/null
  app=
done

# Use the same restricted worker login for the regional queue. Supply local ARM
# observations so that the production Environment-to-region path runs offline.
docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
grant select, insert, update, delete on service_tag_catalog to nsgfw_runtime;
update environment set next_check_at=now();
SQL
docker run --rm -i "${options[@]}" --entrypoint node --workdir /app/apps/server "$image" --input-type=module <<'JS'
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { openDatabase, startInstanceWorker } from "@nsgfw/db";
import { refreshDuePermissions, refreshEnvironmentServiceTags } from "./dist/environment-service.js";

const db = openDatabase(process.env.DATABASE_URL);
let stop;
try {
  const env = await db.selectFrom("environment").select(["tenant_id", "scope"]).executeTakeFirstOrThrow();
  const [subscription] = env.scope.subscriptionIds;
  const permissions = () => refreshDuePermissions({
    db,
    tenantId: env.tenant_id,
    azure: {
      async verifySubscription(id) { assert.equal(id, subscription); },
      async permissions() { return [{ actions: ["*"], notActions: [], conditional: false }]; },
    },
  });
  await permissions();
  assert.equal((await db.selectFrom("environment").select("inventory").executeTakeFirstOrThrow()).inventory, "verified");
  stop = await startInstanceWorker(process.env.DATABASE_URL, {
    permissions,
    serviceTags: () => refreshEnvironmentServiceTags(db, env.tenant_id, {
      async regions(id) { assert.equal(id, subscription); return ["eastus"]; },
      async tags(id, region) {
        assert.equal(id, subscription);
        assert.equal(region, "eastus");
        return [{ name:"Storage.EastUS", prefixes:["192.0.2.0/24"] }];
      },
    }),
  });
  const snapshot = () => db.selectFrom("service_tag_catalog").select(["region", "tags"]).execute();
  for (let i = 0; i < 30 && !(await snapshot()).length; i++) await delay(500);
  assert.deepEqual(await snapshot(), [{ region:"eastus", tags:[{ name:"Storage.EastUS", prefixes:["192.0.2.0/24"] }] }]);
} finally {
  await stop?.();
  await db.destroy();
}
JS
