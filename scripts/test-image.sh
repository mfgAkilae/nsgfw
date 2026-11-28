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

for role in all api worker; do
  echo "Checking image role $role"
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
  docker stop "$app" >/dev/null
  docker rm "$app" >/dev/null
  app=
done
