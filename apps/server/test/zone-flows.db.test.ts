import { randomUUID } from "node:crypto";
import { cachedZoneFlows, openDatabase } from "@nsgfw/db";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  evaluateFlow,
  type DraftPreview,
  type EvaluationRow,
} from "@nsgfw/engine";
import type { FlowImpact, ZoneFlows, ZoneSettings } from "@nsgfw/model";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import { buildAppServer } from "../src/http.js";
import {
  address,
  root,
  schema,
  db,
  zone,
  subscriptionId,
  options,
  restartServer,
  session,
  workspace,
  origin,
  app,
  type Cookies,
} from "./publication-fixture.js";
import { seedCoverage } from "../../../e2e/coverage-fixture.js";
import {
  flowHelperTraffic,
  localTraffic,
} from "../../../packages/azure/test/traffic-fixture.js";

it("serves scoped flows through the Logs API, joins emitted NSG names, isolates cache keys, gates five shared slots, and rechecks revoked grants", async () => {
  const home = {
    ...zone,
    subnetId: zone.vnetId + "/subnets/web",
    managedNsgId:
      "/subscriptions/" +
      subscriptionId +
      "/resourcegroups/test/providers/Microsoft.Network/networkSecurityGroups/nsg",
  };
  await db
    .updateTable("rule_base_value")
    .set({ value: JSON.stringify(home) })
    .where("kind", "=", "zone")
    .where("id", "=", home.id)
    .execute();
  const remote = await seedCoverage(db, home);
  const admin = await session("root"),
    id = randomUUID(),
    viewer = await session(id, false);
  const assignment = {
    scope: "zone:" + home.id,
    role: "viewer",
    principalId: id,
    kind: "user",
  };
  const grant = (method: "DELETE" | "PUT") =>
    app.inject({
      url: "/api/access/assignments",
      method,
      cookies: admin,
      headers: { origin },
      payload:
        method === "PUT"
          ? assignment
          : { scope: assignment.scope, kind: "user", principalId: id },
    });
  expect((await grant("PUT")).statusCode).toBe(204);
  const fixture = localTraffic(home);
  const service = await buildAppServer(undefined, {
    ...options,
    flows: fixture.reader,
    flowIdentity: "tool",
  });
  const replica = await buildAppServer(undefined, {
    ...options,
    flows: fixture.reader,
    flowIdentity: "tool",
  });
  const get = (
    cookies: Cookies,
    params = "",
    target = home.id,
    server = service,
  ) =>
    server.inject({ url: "/api/zones/" + target + "/flows" + params, cookies });
  try {
    expect((await get(viewer, "", remote.id)).statusCode).toBe(404);
    expect(fixture.state.calls).toHaveLength(0);
    const detail = (
      await app.inject({
        url: "/api/zones/" + home.id + "/rules",
        cookies: viewer,
      })
    ).json<{ directions: { inbound: EvaluationRow[] } }>();
    const emitted = detail.directions.inbound.find(
      (row) => row.origin.kind === "rule" && row.origin.ruleId === "local-a",
    );
    if (!emitted) throw new Error("Missing compiled DNS Rule");
    fixture.primary[10] = "UserRule_" + emitted.name;
    fixture.state.rows.push(
      [
        ...fixture.primary.slice(0, 9),
        subscriptionId + "/test/other",
        fixture.primary[10],
        "",
      ],
      [
        ...fixture.primary.slice(0, 9),
        subscriptionId + "/test/nic-acl",
        fixture.primary[10],
        "",
      ],
      [...fixture.primary.slice(0, 10), "DefaultRule_DenyAllInBound", ""],
      [
        ...fixture.primary.slice(0, 9),
        "network-team",
        "HighRisk",
        "network-team",
      ],
    );
    const first = await get(viewer);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      status: "ready",
      rows: [
        {
          decider: {
            kind: "rule",
            id: "local-a",
            number: 1,
            name: "Sandbox DNS",
          },
        },
        { decider: { kind: "unknown" } },
        { decider: { kind: "layer" }, layer: "nic" },
        { decider: { kind: "default", element: "DenyAllInBound" } },
        { decider: { kind: "layer" }, layer: "avnm" },
      ],
    });
    expect((await get(viewer, "", home.id, replica)).json()).toEqual(
      first.json(),
    );
    expect(fixture.state.calls).toHaveLength(1);
    const cache = await sql<{
      ttl: number;
    }>`select extract(epoch from (expires_at-clock_timestamp()))::float8 as ttl from zone_flow_cache`.execute(
      db,
    );
    const ttl = cache.rows[0]?.ttl;
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);
    await db.transaction().execute(async (trx) => {
      for (let i = 0; i < 5; i++)
        await sql`select pg_advisory_xact_lock(1314080592,${i})`.execute(trx);
      expect((await get(viewer, "?days=7")).statusCode).toBe(429);
      expect((await get(viewer)).statusCode).toBe(200);
    });
    fixture.state.status = 429;
    fixture.state.retryAfter = "61";
    const deferred = await get(viewer, "?days=7");
    expect(deferred.statusCode).toBe(429);
    expect(deferred.headers["retry-after"]).toBe("61");
    expect(deferred.json()).toEqual({ status: "busy" });
    fixture.state.retryAfter = "";
    fixture.state.status = 403;
    expect((await get(viewer, "?days=7")).json()).toEqual({
      status: "noAccess",
    });
    fixture.state.status = 200;
    fixture.state.rows = [];
    expect((await get(viewer, "?days=7")).json()).toEqual({
      status: "noAccess",
    });
    fixture.state.permissions = {
      dataSources: [{ resourceId: fixture.workspace }],
    };
    expect((await get(viewer, "?days=7")).json()).toMatchObject({
      status: "ready",
      rows: [],
      newest: null,
    });
    fixture.state.deniedLookup = true;
    expect((await get(viewer, "?direction=outbound")).json()).toEqual({
      status: "noAccess",
    });
    await sql`update zone_flow_cache set expires_at=clock_timestamp()-interval '1 second'`.execute(
      db,
    );
    expect((await get(viewer)).json()).toEqual({ status: "noAccess" });
    expect((await get(viewer, "?days=2")).statusCode).toBe(400);
    fixture.state.deniedLookup = false;
    const provider = fixture.reader.read.bind(fixture.reader);
    fixture.reader.read = async (...args) => {
      expect((await grant("DELETE")).statusCode).toBe(204);
      return provider(...args);
    };
    expect([403, 404]).toContain((await get(viewer, "?days=30")).statusCode);
    const calls = fixture.state.calls.length;
    expect([403, 404]).toContain((await get(viewer)).statusCode);
    expect(fixture.state.calls).toHaveLength(calls);
  } finally {
    await service.close();
    await replica.close();
  }
});

it("serves a cached Flow window to a scoped workload and rechecks its current grant", async () => {
  const peer = await seedCoverage(db, zone);
  const id = randomUUID();
  const scope = "zone:" + zone.id;
  const token = "flow-reader-fixture";
  const read = vi.fn(() =>
    Promise.resolve({
      status: "ready" as const,
      rows: [],
      newest: null,
      intervals: [10],
      filtered: false,
      truncated: false,
    }),
  );
  const grant = (key: string) =>
    sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
      values(${options.tenantId},${key},'servicePrincipal',${id}::uuid,'viewer','fixture')`.execute(
      db,
    );
  await grant(scope);
  await restartServer("app", {
    flows: { read },
    verifyBearer: (value) => {
      if (value !== token) return Promise.reject(new Error("Unexpected token"));
      return Promise.resolve({
        id,
        tenantId: options.tenantId,
        kind: "servicePrincipal",
        name: "Flow reader fixture",
        instanceAdmin: false,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      });
    },
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const get = (zoneId: string) =>
    fetch(origin + "/api/zones/" + zoneId + "/flows", {
      headers: { authorization: "Bearer " + token },
    });
  expect((await get(peer.id)).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
  for (let request = 0; request < 2; request++) {
    const response = await get(zone.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ready", rows: [] });
  }
  expect(read).toHaveBeenCalledTimes(1);
  await grant("zone:" + peer.id);
  await sql`delete from scope_assignment where tenant_id=${options.tenantId} and scope=${scope}
    and principal_id=${id}::uuid and kind='servicePrincipal'`.execute(db);
  expect((await get(zone.id)).status).toBe(404);
  expect(read).toHaveBeenCalledTimes(1);
});

it("fills and expires cached telemetry with a non-owner API login after migration", async () => {
  const roleName = "flow_api_" + randomUUID().replaceAll("-", "");
  const role = sql.id(roleName);
  await sql`create role ${role} login`.execute(root);
  const url = new URL(address);
  url.username = roleName;
  url.password = "";
  const api = openDatabase(url.href);
  try {
    await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(root);
    await sql`grant select,insert,update,delete on zone_flow_cache to ${role}`.execute(
      db,
    );
    const fresh = {
      status: "ready",
      rows: [],
      newest: null,
      intervals: [10],
      filtered: false,
      truncated: false,
    } as const;
    const count = await sql<{
      name: string;
    }>`select current_user as name`.execute(api);
    expect(count.rows[0]?.name).toBe(roleName);
    const result = await cachedZoneFlows(api, ["scoped"], () =>
      Promise.resolve({ ...fresh, rows: [], intervals: [10] }),
    );
    expect(result).toEqual(fresh);
    await sql`update zone_flow_cache set expires_at=clock_timestamp()`.execute(
      db,
    );
    expect(
      await cachedZoneFlows(api, ["scoped"], () =>
        Promise.resolve({ status: "noAccess" }),
      ),
    ).toEqual({ status: "noAccess" });
    expect(
      (await sql`select * from zone_flow_cache`.execute(db)).rows,
    ).toHaveLength(0);
    let countRunning = 0;
    let release = (): void => undefined;
    const gate = new Promise<void>((wake) => {
      release = wake;
    });
    const pending = Array.from({ length: 5 }, (_, i) =>
      cachedZoneFlows(api, [String(i)], async () => {
        countRunning++;
        await gate;
        return { ...fresh, rows: [], intervals: [10] };
      }),
    );
    try {
      await vi.waitFor(() => {
        expect(countRunning).toBe(5);
      });
      expect(
        await cachedZoneFlows(api, ["sixth"], () =>
          Promise.resolve({ status: "noAccess" }),
        ),
      ).toEqual({ status: "busy" });
    } finally {
      release();
      expect(await Promise.all(pending)).toEqual(
        Array.from({ length: 5 }, () => fresh),
      );
    }
  } finally {
    await api.destroy();
    await sql`drop owned by ${role}`.execute(root);
    await sql`drop role ${role}`.execute(root);
  }
});

it(
  "stages an allow after all Rules and evaluates tightening against the current draft",
  { timeout: 20000 },
  async () => {
    const home = {
      ...zone,
      subnetId: zone.vnetId + "/subnets/web",
      managedNsgId:
        "/subscriptions/" +
        subscriptionId +
        "/resourceGroups/test/providers/Microsoft.Network/networkSecurityGroups/nsg",
      settings: {
        ...zone.settings,
        egressPosture: "destination-enforced" as const,
        inheritedDefaults: {
          ...zone.settings.inheritedDefaults,
          outboundToInternet: true,
        },
      },
    };
    await db
      .updateTable("rule_base_value")
      .set({ value: JSON.stringify(home) })
      .where("kind", "=", "zone")
      .where("id", "=", home.id)
      .execute();
    await db.deleteFrom("deployed_state").execute();
    await seedCoverage(db, home);
    await restartServer("app", { flows: flowHelperTraffic(home) });
    const editor = await session("root"),
      viewer = await session(randomUUID(), false);
    const path = "/api/zones/" + home.id + "/flows";
    const get = (url: string, cookies = editor) => app.inject({ url, cookies });
    const create = (
      key: string,
      token: string,
      direction: "inbound" | "outbound",
      days: number,
      cookies = editor,
    ) =>
      app.inject({
        method: "POST",
        url: path + "/rules",
        cookies,
        headers: { origin },
        payload: { key, token, direction, days },
      });
    const impact = async (token: string) => {
      const res = await get(
        path + "?direction=outbound&impactToken=" + encodeURIComponent(token),
      );
      expect(res.statusCode, res.body).toBe(200);
      return res.json<Extract<FlowImpact, { status: "ready" }>>();
    };
    const before = await workspace(editor);
    const originalImpact = await impact(before.token);
    expect(originalImpact).toMatchObject({
      status: "ready",
      changes: {
        strict: {
          rows: [{ destination: "10.29.0.42" }],
          uncertain: 1,
          allowRules: 0,
        },
        outboundToInternet: {
          rows: [{ destination: "203.0.113.17" }],
          uncertain: 1,
        },
      },
    });
    const inbound = (await get(path)).json<
      Extract<ZoneFlows, { status: "ready" }>
    >();
    const key = inbound.rows[0]?.ruleKey;
    if (!key) throw new Error("Expected New Rule from the denied aggregate");
    expect(
      (await create(key, before.token, "inbound", 1, viewer)).statusCode,
    ).toBe(403);
    expect(
      (await create("a".repeat(64), before.token, "inbound", 1)).statusCode,
    ).toBe(409);
    const created = await create(key, before.token, "inbound", 1);
    expect(created.statusCode, created.body).toBe(200);
    const first = created.json<RuleWorkspace & { createdRuleId: string }>();
    expect(first.rules.slice(0, -1)).toEqual(before.rules);
    expect(first.rules.at(-1)).toMatchObject({
      id: first.createdRuleId,
      action: "allow",
    });
    expect(first.rules.at(-1)?.comment).toContain("203.0.113.5");
    expect(first.objects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "ip", address: "203.0.113.5" }),
        expect.objectContaining({
          kind: "ip",
          address: "10.0.0.22",
          vnetBinding: [home.vnetId],
        }),
        expect.objectContaining({
          kind: "service",
          protocol: "tcp",
          ports: { from: 8443, to: 8443 },
        }),
      ]),
    );
    expect((await create(key, before.token, "inbound", 1)).statusCode).toBe(
      409,
    );
    const strictFlow = (await impact(first.token)).changes.strict?.rows[0]
      ?.ruleKey;
    if (!strictFlow)
      throw new Error("Expected allow Rule action for strict egress evidence");
    const kept = await create(strictFlow, first.token, "outbound", 30);
    expect(kept.statusCode, kept.body).toBe(200);
    const second = kept.json<RuleWorkspace>();
    expect(second.changeSet?.id).toBe(first.changeSet?.id);
    expect((await impact(second.token)).changes.strict).toMatchObject({
      rows: [],
      allowRules: 1,
    });
    await expect
      .poll(
        async () => {
          const response = await get("/api/change-sets/current/preview");
          return response.json<{
            summary: { status: string; reason: string | null };
          }>().summary;
        },
        { timeout: 6000 },
      )
      .toMatchObject({ status: "ready", reason: null });
  },
);

it(
  "checks selected settings against staged fallback and revalidates explicit evidence",
  { timeout: 20000 },
  async () => {
    const home = {
      ...zone,
      subnetId: zone.vnetId + "/subnets/web",
      managedNsgId:
        "/subscriptions/" +
        subscriptionId +
        "/resourceGroups/test/providers/Microsoft.Network/networkSecurityGroups/nsg",
      settings: {
        ...zone.settings,
        egressPosture: "destination-enforced" as const,
        inheritedDefaults: {
          ...zone.settings.inheritedDefaults,
          outboundToVirtualNetwork: true,
        },
      },
    };
    await db
      .updateTable("rule_base_value")
      .set({ value: JSON.stringify(home) })
      .where("kind", "=", "zone")
      .where("id", "=", home.id)
      .execute();
    await db.deleteFrom("deployed_state").execute();
    await seedCoverage(db, home, true);
    const cookies = await session("root");
    const zonePath = "/api/zones/" + home.id;
    const get = (url: string) => app.inject({ url, cookies });
    const write = (url: string, method: "PUT" | "POST", payload: object) =>
      app.inject({ url, cookies, method, headers: { origin }, payload });
    const compiled = (await get(zonePath + "/rules")).json<{
      directions: { outbound: EvaluationRow[] };
    }>();
    const emitted = compiled.directions.outbound.find(
      (r) =>
        r.origin.kind === "rule" && r.origin.ruleId === "flow-helper-allow",
    );
    if (!emitted) throw new Error("Missing original compiled outbound Allow");
    await restartServer("app", {
      flows: flowHelperTraffic(home, true, emitted.name),
    });
    const impact = async (token: string, settings?: ZoneSettings) => {
      const params = new URLSearchParams({
        direction: "outbound",
        impactToken: token,
      });
      if (settings) params.set("impactSettings", JSON.stringify(settings));
      const response = await get(zonePath + "/flows?" + params.toString());
      expect(response.statusCode, response.body).toBe(200);
      return response.json<Extract<FlowImpact, { status: "ready" }>>();
    };
    const before = await workspace(cookies);
    const staged = {
      ...home.settings,
      inheritedDefaults: {
        ...home.settings.inheritedDefaults,
        outboundToVirtualNetwork: false,
      },
    };
    const strict = { ...home.settings, egressPosture: "strict" as const };
    const combined = { ...staged, egressPosture: "strict" as const };
    const inherited = "10.0.2.7";
    const explicit = "10.0.2.8";
    for (const alone of [staged, strict]) {
      const result = await impact(before.token, alone);
      expect(
        result.selected?.rows.some((r) => r.destination === inherited),
      ).toBe(false);
    }
    const together = await impact(before.token, combined);
    expect(
      together.selected?.rows.some((r) => r.destination === inherited),
    ).toBe(true);
    expect(
      together.selected?.rows.some((r) => r.destination === explicit),
    ).toBe(false);

    const settings = await write(zonePath + "/settings", "PUT", {
      token: before.token,
      value: staged,
    });
    expect(settings.statusCode, settings.body).toBe(200);
    const { token } = settings.json<{ token: string }>();
    const fallback = await impact(token, combined);
    expect(
      fallback.selected?.rows.some((r) => r.destination === inherited),
    ).toBe(true);
    expect(
      (await impact(token)).changes.strict?.rows.some(
        (r) => r.destination === inherited,
      ),
    ).toBe(true);

    const rule = before.rules.find((r) => r.id === "flow-helper-allow");
    if (!rule) throw new Error("Missing committed Rule");
    const disabled = await write("/api/rules/" + rule.id, "PUT", {
      token,
      verb: "edit",
      rule: { ...rule, enabled: false },
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    const latest = disabled.json<RuleWorkspace>();
    const regular = (
      await get(zonePath + "/flows?direction=outbound&days=30")
    ).json<Extract<ZoneFlows, { status: "ready" }>>();
    expect(regular.rows.find((r) => r.destination === explicit)).toMatchObject({
      decider: { kind: "rule", id: rule.id },
    });
    expect(
      regular.rows.find((r) => r.destination === explicit)?.ruleKey,
    ).toBeUndefined();
    const afterEdit = await impact(latest.token, combined);
    const key = afterEdit.selected?.rows.find(
      (r) => r.destination === explicit,
    )?.ruleKey;
    if (!key)
      throw new Error("Missing Settings action for originally explicit Allow");
    expect(
      afterEdit.selected?.rows.some((r) => r.destination === inherited),
    ).toBe(true);

    const create = (settings?: ZoneSettings) =>
      write(zonePath + "/flows/rules", "POST", {
        token: latest.token,
        direction: "outbound",
        days: 30,
        key,
        settings,
      });
    expect((await create()).statusCode).toBe(409);
    expect((await create(staged)).statusCode).toBe(409);
    const kept = await create(combined);
    expect(kept.statusCode, kept.body).toBe(200);
    const keptDraft = kept.json<RuleWorkspace & { createdRuleId: string }>();
    expect(keptDraft.rules.at(-1)?.id).toBe(keptDraft.createdRuleId);
    const remaining = await impact(keptDraft.token, combined);
    expect(
      remaining.selected?.rows.some((r) => r.destination === explicit),
    ).toBe(false);
    expect(
      remaining.selected?.rows.some((r) => r.destination === inherited),
    ).toBe(true);

    const saved = await write(zonePath + "/settings", "PUT", {
      token: keptDraft.token,
      value: combined,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const { changeSet } = await workspace(cookies);
    if (!changeSet) throw new Error("Missing Current Change set");
    const previewPath =
      "/api/change-sets/" +
      changeSet.id +
      "/previews/" +
      String(changeSet.revision);
    await expect
      .poll(
        async () => {
          const response = await get(previewPath);
          return response.statusCode === 200
            ? response.json<{ artifact?: DraftPreview }>().artifact?.status
            : response.statusCode;
        },
        { timeout: 6000 },
      )
      .toBe("ready");
    const { artifact } = (await get(previewPath)).json<{
      artifact: DraftPreview;
    }>();
    if (artifact.status !== "ready")
      throw new Error("Missing compiled Preview");
    const change = artifact.preview.nsgs.find(
      (n) => n.managedNsgId === home.managedNsgId,
    );
    if (!change) throw new Error("Missing compiled Zone NSG");
    const outbound = new Map(
      compiled.directions.outbound.map((r) => [r.name, r]),
    );
    for (const item of change.rules) {
      if ("before" in item && item.before.direction === "outbound")
        outbound.delete(item.before.rule.name);
      if ("after" in item && item.after.direction === "outbound") {
        const { origin, sourcePorts, ...row } = item.after.rule;
        if (!origin || (sourcePorts && sourcePorts !== "*"))
          throw new Error(
            "Missing translated rule origin or unexpected source ports",
          );
        outbound.set(row.name, { ...row, origin });
      }
    }
    const policy = {
      managedNsgId: home.managedNsgId,
      inbound: [],
      outbound: [...outbound.values()],
    };
    const verdict = (address: string, port: number) =>
      evaluateFlow(
        [policy],
        {
          source: { address: "10.0.0.22", managedNsgId: home.managedNsgId },
          destination: { address },
          protocol: "tcp",
          port,
        },
        { scopes: [] },
      ).outbound?.verdict;
    expect(verdict(explicit, 9443)).toBe("allow");
    expect(verdict(inherited, 443)).toBe("deny");
  },
);
