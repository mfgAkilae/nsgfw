#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: bash scripts/test-image.sh IMAGE}
script_dir=$(cd "$(dirname "$0")" && pwd)
app=
peer=
db=$(docker run --detach --network none --mount "type=bind,src=$script_dir,dst=/grants,readonly" --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)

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

# Exercise the combined grants used after an Azure migration against real PostgreSQL.
sql 'create role nsgfw_tool login'
for grants in test-image-roles grant-audit-runtime grant-drift-runtime grant-pgboss-runtime verify-hosting-grants; do
  docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -d postgres -U nsgfw_migrate \
    -v combined_role=nsgfw_tool -v runtime_role=nsgfw_tool -v audit_worker=true -v drift_worker=true \
    -f "/grants/$grants.sql"
done
sql 'create database hosting_restore template postgres'
marker='fixture-backup 2026-11-01T10:00:00Z'
app=$(docker run --detach --network "container:$db" \
  --env DATABASE_URL=postgresql://nsgfw_tool@127.0.0.1/hosting_restore \
  --env NSGFW_RESTORE_MARKER="$marker" --env NSGFW_IMAGE_FIXTURE=1 \
  --mount "type=bind,src=$script_dir/test-recovery-probe.ts,dst=/tmp/test-recovery-probe.ts,readonly" \
  --entrypoint node "$image" /tmp/test-recovery-probe.ts --role all)
await_ready "$app" 8081
[[ $(docker exec "$db" psql -X -At -d hosting_restore -U nsgfw_tool -c "select reason from instance_recovery") == "Database restore: $marker" ]]
docker stop "$app" >/dev/null
docker rm "$app" >/dev/null
app=

# The serving processes run as a non-owner with no schema creation privileges.
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -f /grants/test-image-roles.sql
docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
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
# Upgrade a worker with inherited Deployed-state reads and direct ARM checkpoint writes.
sql 'create role deployed_state_reader nologin'
sql 'grant select on deployed_state to deployed_state_reader'
sql 'revoke select on deployed_state from nsgfw_runtime'
sql 'grant deployed_state_reader to nsgfw_runtime'
[[ $(sql "select has_table_privilege('nsgfw_runtime','deployed_state','SELECT')
  and has_column_privilege('nsgfw_runtime','arm_resource_write','confirmed_at','UPDATE')
  and not has_table_privilege('nsgfw_runtime','resource_drift','UPDATE')") == t ]]
for drift_role in nsgfw_api nsgfw_runtime; do
  drift_worker=false
  if [[ "$drift_role" == nsgfw_runtime ]]; then drift_worker=true; fi
  docker exec -i "$db" psql -X -d postgres -U nsgfw_migrate -v runtime_role="$drift_role" -v drift_worker="$drift_worker" < "$script_dir/grant-drift-runtime.sql"
done
[[ $(sql "select has_table_privilege('nsgfw_runtime','resource_drift','UPDATE')
  and has_table_privilege('nsgfw_runtime','drift_check','UPDATE')
  and has_table_privilege('nsgfw_api','resource_drift','SELECT')
  and has_table_privilege('nsgfw_runtime','security_layer_read','UPDATE')
  and has_column_privilege('nsgfw_runtime','terraform_overwrite','import_position','UPDATE')
  and not has_any_column_privilege('nsgfw_api','terraform_overwrite','UPDATE')
  and has_table_privilege('nsgfw_api','security_layer_read','SELECT')
  and not has_table_privilege('nsgfw_api','security_layer_read','INSERT,UPDATE,DELETE')
  and not has_table_privilege('nsgfw_api','resource_drift','INSERT,UPDATE,DELETE')
  and not has_table_privilege('nsgfw_api','drift_check','INSERT,UPDATE,DELETE')") == t ]]
# Simulate an upgrade where audit privileges are present but a bearer grant is missing.
sql 'revoke update(refresh_until) on bearer_membership from nsgfw_api'
app=$(docker run --detach --network "container:$db" --env DATABASE_URL=postgresql://nsgfw_api@127.0.0.1/postgres \
  --env ENTRA_TENANT_ID=00000000-0000-0000-0000-000000000001 --env ENTRA_CLIENT_ID=00000000-0000-0000-0000-000000000002 \
  --env ENTRA_MANAGED_IDENTITY_CLIENT_ID=00000000-0000-0000-0000-000000000003 \
  --env PUBLIC_ORIGIN=https://console.example.test --env ACCESS_CONTACT=fixture "$image" --role api)
[[ $(timeout 15 docker wait "$app") == 1 ]]
docker logs "$app" 2>&1 | grep -F 'Apply the audit grants after migration.'
docker rm "$app" >/dev/null
app=
docker exec -i "$db" psql -X -d postgres -U nsgfw_migrate -v runtime_role=nsgfw_api < "$script_dir/grant-audit-runtime.sql"
check_bearer() {
  docker run --rm -i --network "container:$db" --env DATABASE_URL=postgresql://nsgfw_api@127.0.0.1/postgres \
    --entrypoint node --workdir /app/apps/server "$image" --input-type=module - "$1" < "$script_dir/test-bearer-runtime.mjs"
}
# A script collector can project the workspace without any console preferences privileges.
sql 'revoke all on user_preferences from nsgfw_api'
sql 'update instance_recovery set checked_at=now(),check_pending=false'
check_bearer reader
sql 'grant select, insert, update(language, theme) on user_preferences to nsgfw_api'
[[ $(sql 'select count(*) from user_preferences') == 0 ]]
docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
-- SELECT FOR UPDATE needs UPDATE on one column to lock the author during draft writes.
grant select(tenant_id,object_id), insert(tenant_id,object_id), update(theme)
  on user_preferences to nsgfw_api,nsgfw_runtime;
grant insert, update(revision,discarded) on change_set to nsgfw_api,nsgfw_runtime;
grant insert, update(set_id,token) on current_change_set to nsgfw_api,nsgfw_runtime;
grant insert on rule_operation,object_operation to nsgfw_api,nsgfw_runtime;
SQL
check_bearer editor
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
docker exec -i "$db" psql -X -d postgres -U nsgfw_migrate -v api_role=nsgfw_api < "$script_dir/grant-pgboss-health.sql"
[[ $(sql "select not has_column_privilege('nsgfw_api','pgboss.job','data','select')
  and not has_column_privilege('nsgfw_api','pgboss.job','output','select')
  and not has_table_privilege('nsgfw_api','pgboss.job','insert,update,delete')") == t ]]

for role in all api worker; do
  echo "Checking image role $role"
  login=nsgfw_runtime
  if [[ "$role" == api ]]; then login=nsgfw_api; fi
  options=(--network "container:$db" --env "DATABASE_URL=postgresql://$login@127.0.0.1/postgres")
  if [[ "$role" == api ]]; then
    options+=(--env PUBLIC_ORIGIN=https://console.example.test --env ACCESS_CONTACT=fixture
      --env ENTRA_TENANT_ID=00000000-0000-4000-8000-000000000098
      --env ENTRA_CLIENT_ID=00000000-0000-4000-8000-000000000001
      --env ENTRA_CERTIFICATE_PATH=/tmp/health-certificate.pem
      --env 'NSGFW_TOOL_PATHS=[{"source":{"address":"192.0.2.1"},"destination":{"address":"198.51.100.53"},"protocol":"udp","port":53}]')
  fi
  started=$(sql "select clock_timestamp()")
  sql "update environment set inventory='verified', next_check_at=now()"
  sql "update network_observation set next_read_at=now()"
  fixture=(--mount "type=bind,src=$script_dir/test-recovery-probe.ts,dst=/tmp/test-recovery-probe.ts,readonly" --env NSGFW_IMAGE_FIXTURE=1 --entrypoint node)
  app=$(docker run --detach "${options[@]}" "${fixture[@]}" "$image" /tmp/test-recovery-probe.ts --role "$role")
  await_ready "$app" 8081
  docker exec "$app" node --input-type=module -e '
    import assert from "node:assert/strict";
    for (const path of ["/livez", "/readyz"]) {
      const response = await fetch("http://127.0.0.1:8081" + path);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "");
    }
    assert.equal((await fetch("http://127.0.0.1:8081/")).status, 404);
    assert.equal((await fetch("http://127.0.0.1:8081/api/health/readiness")).status, 404);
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
    openssl req -x509 -newkey rsa:2048 -noenc -days 10 -subj /CN=HealthFixture -keyout - 2>/dev/null |
      docker exec -i "$app" sh -c 'cat > /tmp/health-certificate.pem'
    echo "Checking deployed and admin Tool paths through the restricted API"
    docker exec -i --workdir /app/apps/server "$app" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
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
  const health = new URL("/api/health/readiness", url);
  const anonymous = await fetch(health);
  assert.equal(anonymous.status, 401);
  assert.equal(await anonymous.text(), "");
  await admin.updateTable("environment").set({ tenant_id: process.env.ENTRA_TENANT_ID }).execute();
  const environment = await admin.selectFrom("environment").select(["id", "scope"]).executeTakeFirstOrThrow();
  const scope = "/subscriptions/" + environment.scope.subscriptionIds[0];
  const action = "Microsoft.Network/networkSecurityGroups/write";
  await admin.insertInto("permission_check").values({
    environment_id: environment.id, scope, role: "Writer", missing: [action], unverified: [],
  }).onConflict(oc => oc.columns(["environment_id","scope","role"]).doUpdateSet({ missing: [action], unverified: [] })).execute();
  await admin.insertInto("environment_member").values({
    environment_id: environment.id, resource: scope,
  }).onConflict(oc => oc.doNothing()).execute();
  const zones = ["fixture-alpha", "fixture-beta", "fixture-peer"];
  const vnetId = scope + "/resourceGroups/network/providers/Microsoft.Network/virtualNetworks/fixture";
  await admin.insertInto("rule_base_value").values(zones.map((id, index) => ({
    kind: "zone", id, first_version: 0,
    value: JSON.stringify({
      id, name: id, environmentId: environment.id,
      vnetId, subnetId: vnetId + "/subnets/" + id,
      managedNsgId: scope + "/resourceGroups/network/providers/Microsoft.Network/networkSecurityGroups/" + id,
      prefixes: ["192.0.2." + index + "/32"],
      settings: {
        egressPosture: "destination-enforced",
        extraPrefixes: [],
        inheritedDefaults: { inboundFromVirtualNetwork: true, outboundToVirtualNetwork: true, outboundToInternet: true },
      },
    }),
  }))).execute();
  await admin.executeQuery({
    sql: "insert into pgboss.job (name,state,completed_on,data,output) values ('environment-permissions','failed',now(),'{\"hidden\":true}','{\"hidden\":true}')",
    parameters: [],
  });
  const report = await fetch(health, { headers });
  assert.equal(report.status, 200);
  assert.equal(report.headers.get("cache-control"), "no-store");
  const details = await report.json();
  const permission = details.problems.find(problem => problem.missing?.includes(action));
  assert.deepEqual(permission?.zones, zones.map(id => ({ id, name: id })));
  assert.ok(details.jobs.some(job => job.name === "environment-permissions" && job.failed > 0));
  assert.equal(details.certificate.status, "expiring");
  assert.match(details.certificate.expiresAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.doesNotMatch(JSON.stringify(details), /hidden|HealthFixture|health-certificate\.pem/);
  const pemPath = process.env.ENTRA_CERTIFICATE_PATH;
  const pem = await readFile(pemPath);
  const certificate = new X509Certificate(pem).toString();
  const wrongKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  for (const unusable of [certificate, certificate + wrongKey.export({ type: "pkcs8", format: "pem" })]) {
    await writeFile(pemPath, unusable);
    const invalid = await fetch(health, { headers });
    assert.equal(invalid.status, 200);
    assert.deepEqual((await invalid.json()).certificate, { status: "unavailable" });
  }
  await writeFile(pemPath, pem);
  assert.equal((await (await fetch(health, { headers })).json()).certificate.status, "expiring");
  const chain = await fetch(new URL("/api/health/audit-chain", url), { headers });
  assert.equal(chain.status, 200);
  assert.equal((await chain.json()).status, "intact");
  const viewer = randomBytes(32).toString("base64url");
  const viewerId = randomUUID();
  await replaceSession(admin, undefined, {
    session_hash: createHash("sha256").update(viewer).digest("base64url"),
    tenant_id: process.env.ENTRA_TENANT_ID, object_id: viewerId,
    display_name: "Scoped fixture", instance_admin: false,
  }, []);
  await admin.insertInto("scope_assignment").values(zones.slice(0, 2).map(id => ({
    tenant_id: process.env.ENTRA_TENANT_ID, scope: "zone:" + id,
    kind: "user", principal_id: viewerId, role: "viewer", assigned_by: "fixture",
  }))).execute();
  const viewerHeaders = { cookie: "__Host-nsgfw-session=" + viewer };
  const scoped = await fetch(health, { headers: viewerHeaders });
  assert.equal(scoped.status, 200);
  const { problems, ...instanceDetails } = await scoped.json();
  assert.deepEqual(instanceDetails, {});
  assert.equal(problems.length, details.problems.length);
  for (const problem of problems) assert.deepEqual(problem.zones, permission.zones.slice(0, 2));
  await admin.deleteFrom("scope_assignment").where("principal_id", "=", viewerId)
    .where("scope", "=", "zone:fixture-beta").execute();
  const reduced = await fetch(health, { headers: viewerHeaders });
  assert.equal(reduced.status, 200);
  for (const problem of (await reduced.json()).problems) assert.deepEqual(problem.zones, permission.zones.slice(0, 1));
  const denied = await fetch(new URL("/api/health/audit-chain", url), { headers: viewerHeaders });
  assert.equal(denied.status, 403);
  assert.equal(await denied.text(), "");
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
    peer=$(docker run --detach "${options[@]}" --env HEALTH_PORT=8082 "${fixture[@]}" "$image" /tmp/test-recovery-probe.ts --role worker)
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
