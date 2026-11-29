import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { armMatches } from "@nsgfw/azure";
import { openDatabase } from "@nsgfw/db";
import { armSecurityRules, engineVersion } from "@nsgfw/engine";
import { environmentId, rule, session } from "../estate.mjs";
import { database, origin, profile, resourceIds } from "./config.mjs";

const db = openDatabase(database, "migrate");
const expected = new Set(
  Array.from({ length: profile.writes }, (_, i) => resourceIds.nsg(i)),
);
const ruleId = "worker-sizing";
const provider = async () => {
  const res = await fetch("http://arm:8080/bench/evidence", {
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(res.status, 200);
  return res.json();
};

async function publish() {
  const { cookie } = await session(db, "publisher", new Date());
  async function http(method, path, status, body) {
    const response = await fetch("http://api:8080" + path, {
      method,
      headers: { origin, cookie, "content-type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(300000),
    });
    const text = await response.text();
    assert.equal(
      response.status,
      status,
      method + " " + path + " " + text.slice(0, 320),
    );
    return text ? JSON.parse(text) : undefined;
  }
  await http("PUT", "/api/instance/approval", 204, { level: "none" });
  const { token } = await http("GET", "/api/rule-base", 200);
  const edit = rule(
    ruleId,
    Array.from({ length: profile.writes }, (_, i) => "z" + i),
    ["a" + (profile.zones / 2 - 1)],
  );
  const { changeSet, token: editToken } = await http(
    "PUT",
    "/api/rules/" + ruleId,
    200,
    { token, verb: "create", rule: edit },
  );
  const deadline = Date.now() + 300000;
  for (;;) {
    const { summary } = await http(
      "GET",
      "/api/change-sets/current/preview",
      200,
    );
    if (summary) {
      assert.equal(summary.status, "ready");
      assert.equal(summary.nsgs, profile.writes);
      break;
    }
    assert(Date.now() < deadline, "Preview deadline expired");
    await delay(200);
  }
  const before = await provider();
  const started = performance.now();
  const { number } = await http("POST", "/api/versions", 201, {
    setId: changeSet.id,
    revision: changeSet.revision,
    token: editToken,
    description: "Worker sizing fixture",
  });
  assert.equal(number, 2);
  const publicationMs = performance.now() - started;
  const after = await provider();
  assert(
    after.calls.quotas > before.calls.quotas,
    "Stage 1 did not check quota",
  );
  assert(
    after.calls.policies - before.calls.policies >= profile.writes,
    "Stage 1 did not check policy",
  );
  assert.equal(after.writes.length, 0);
  const deployment = await db
    .selectFrom("arm_deployment")
    .select("status")
    .where("environment_id", "=", environmentId)
    .where("version", "=", number)
    .executeTakeFirstOrThrow();
  assert.equal(deployment.status, "queued");
  console.log(
    JSON.stringify({
      phase: "published",
      version: number,
      publicationMs,
      stage1QuotaRequests: after.calls.quotas - before.calls.quotas,
      stage1PolicyRequests: after.calls.policies - before.calls.policies,
    }),
  );
}

async function verify() {
  const started = performance.now();
  const timeoutMs = profile.zones === 20000 ? 7200000 : 180000;
  for (;;) {
    const row = await db
      .selectFrom("arm_deployment")
      .select(["status", "error", "prechecked"])
      .where("environment_id", "=", environmentId)
      .where("version", "=", 2)
      .executeTakeFirstOrThrow();
    if (row.status === "deployed") {
      assert.equal(row.error, null);
      assert.equal(row.prechecked, true);
      break;
    }
    assert(
      ["queued", "running", "waiting"].includes(row.status),
      JSON.stringify(row),
    );
    assert(
      performance.now() - started < timeoutMs,
      "Deployment deadline expired: " + JSON.stringify(row),
    );
    await delay(500);
  }
  const terminalMs = performance.now() - started;
  const version = await db
    .selectFrom("version_commit")
    .select(["number", "engine_version", "description"])
    .orderBy("number", "desc")
    .executeTakeFirstOrThrow();
  assert.deepEqual(version, {
    number: 2,
    engine_version: engineVersion,
    description: "Worker sizing fixture",
  });
  const published = await db
    .selectFrom("rule_base_value")
    .select("value")
    .where("kind", "=", "rule")
    .where("id", "=", ruleId)
    .where("first_version", "=", 2)
    .executeTakeFirstOrThrow();
  assert.equal(published.value.source.length, profile.writes);

  const writes = await db
    .selectFrom("arm_resource_write")
    .innerJoin("deployed_state", (join) =>
      join
        .onRef(
          "deployed_state.resource_id",
          "=",
          "arm_resource_write.resource_id",
        )
        .onRef(
          "deployed_state.environment_id",
          "=",
          "arm_resource_write.environment_id",
        ),
    )
    .select([
      "arm_resource_write.resource_id as resource",
      "arm_resource_write.status",
      "arm_resource_write.target",
      "arm_resource_write.confirmed_at",
      "deployed_state.arm_state",
      "deployed_state.value",
    ])
    .where("arm_resource_write.version", "=", 2)
    .where("arm_resource_write.environment_id", "=", environmentId)
    .execute();
  assert.equal(writes.length, profile.writes);
  assert.deepEqual(new Set(writes.map((write) => write.resource)), expected);
  const live = await provider();
  assert.equal(live.writes.length, profile.writes);
  assert.deepEqual(new Set(live.writes), expected);
  assert(live.calls.permissions > 0);
  assert.equal(
    live.calls.quotas,
    2,
    "Expected one quota GET in each precheck stage",
  );
  assert(live.calls.policies >= 2 * profile.writes);
  assert.equal(live.distinctReadsSinceLastWrite, 2 * profile.zones);
  assert.equal(live.calls.unsupported, 0);
  const facts = await db
    .selectFrom("version_fact")
    .select("value")
    .where("kind", "=", "nsgRule")
    .where("first_version", "=", 2)
    .execute();
  assert.deepEqual(
    new Set(
      facts
        .filter(({ value }) => value.rule.origin.ruleId === ruleId)
        .map(({ value }) => value.nsg),
    ),
    expected,
  );
  for (const write of writes) {
    assert.equal(write.status, "confirmed");
    assert(write.confirmed_at);
    assert.equal(write.target.kind, "nsg");
    assert.equal(write.arm_state.tags["nsgfw-version"], "2");
    assert.deepEqual(write.arm_state.rules, armSecurityRules(write.value));
    assert.equal(write.arm_state.location, "eastus");
    assert.deepEqual(write.arm_state, {
      ...write.target,
      location: write.target.location ?? "eastus",
    });
    assert(armMatches(live.resources[write.resource], write.arm_state));
    assert(
      live.readsAfterWrite[write.resource] >= 2,
      "Missing dispatch and final readbacks for " + write.resource,
    );
  }
  console.log(
    JSON.stringify({
      phase: "verified",
      version: 2,
      engineVersion,
      terminalMs,
      writes: writes.length,
      minimumReadbacksPerWrite: Math.min(
        ...Object.values(live.readsAfterWrite),
      ),
      finalReadbacks: live.distinctReadsSinceLastWrite,
      providerCalls: live.calls,
    }),
  );
}

try {
  assert(["publish", "verify"].includes(process.argv[2]));
  await (process.argv[2] === "publish" ? publish() : verify());
} finally {
  await db.destroy();
}
