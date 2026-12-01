import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminToolPathsSchema, toolPathsSchema } from "@nsgfw/model";
import { readConfig, readToolPathsConfig } from "../src/config.js";
import { buildAppServer, buildHealthServer } from "../src/http.js";

const databaseEnv = { DATABASE_URL: "postgresql://localhost/nsgfw" };

it("defaults to all with separate ports, and reads role and port overrides", () => {
  expect(readConfig([], databaseEnv)).toMatchObject({
    role: "all",
    appPort: 8080,
    healthPort: 8081,
  });
  expect(
    readConfig(["--role=api"], {
      ...databaseEnv,
      APP_PORT: "9000",
      HEALTH_PORT: "9001",
    }),
  ).toMatchObject({ role: "api", appPort: 9000, healthPort: 9001 });
  expect(readConfig(["--role", "worker"], databaseEnv)).not.toHaveProperty(
    "appPort",
  );
  expect(readConfig(["--role", "migrate"], databaseEnv)).not.toHaveProperty(
    "healthPort",
  );
});

it("reads an optional Preview worker count for serving roles", () => {
  expect(readConfig([], databaseEnv)).toHaveProperty(
    "previewWorkers",
    undefined,
  );
  expect(
    readConfig(["--role", "api"], {
      ...databaseEnv,
      NSGFW_PREVIEW_WORKERS: "4",
    }),
  ).toMatchObject({ role: "api", previewWorkers: 4 });
  expect(
    readConfig(["--role", "worker"], {
      ...databaseEnv,
      NSGFW_PREVIEW_WORKERS: "4",
    }),
  ).not.toHaveProperty("previewWorkers");
  for (const value of ["", "0", "17", "2.5", "04x", "-1"])
    expect(() =>
      readConfig([], { ...databaseEnv, NSGFW_PREVIEW_WORKERS: value }),
    ).toThrow("NSGFW_PREVIEW_WORKERS");
  expect(
    readConfig([], { ...databaseEnv, NSGFW_PREVIEW_WORKERS: "16" }),
  ).toMatchObject({ previewWorkers: 16 });
});

it("reads the Preview debounce, pool size and Rule write admission, keeping room in the pool", () => {
  expect(readConfig([], databaseEnv)).toMatchObject({
    ruleWriteLimit: undefined,
    database: { previewDebounceMs: 150 },
  });
  expect(readConfig([], databaseEnv).database).not.toHaveProperty("poolSize");
  expect(
    readConfig(["--role", "worker"], {
      ...databaseEnv,
      NSGFW_PREVIEW_DEBOUNCE_MS: "0",
      NSGFW_DATABASE_POOL_SIZE: "12",
      NSGFW_RULE_WRITE_LIMIT: "99",
    }),
  ).toEqual({
    role: "worker",
    databaseUrl: databaseEnv.DATABASE_URL,
    healthPort: 8081,
    database: { previewDebounceMs: 0, poolSize: 12 },
  });
  expect(
    readConfig(["--role", "api"], {
      ...databaseEnv,
      NSGFW_PREVIEW_DEBOUNCE_MS: "2000",
      NSGFW_DATABASE_POOL_SIZE: "14",
      NSGFW_RULE_WRITE_LIMIT: "10",
    }),
  ).toMatchObject({
    ruleWriteLimit: 10,
    database: { previewDebounceMs: 2000, poolSize: 14 },
  });
  expect(
    readConfig([], { ...databaseEnv, NSGFW_RULE_WRITE_LIMIT: "6" }),
  ).toMatchObject({ ruleWriteLimit: 6 });
  for (const [env, message] of [
    [{ NSGFW_RULE_WRITE_LIMIT: "7" }, "leave 4 of the 10"],
    [{ NSGFW_DATABASE_POOL_SIZE: "7" }, "leave 4 of the 7"],
    [{ NSGFW_RULE_WRITE_LIMIT: "0" }, "NSGFW_RULE_WRITE_LIMIT"],
    [{ NSGFW_RULE_WRITE_LIMIT: "33" }, "NSGFW_RULE_WRITE_LIMIT"],
    [{ NSGFW_DATABASE_POOL_SIZE: "4" }, "NSGFW_DATABASE_POOL_SIZE"],
    [{ NSGFW_DATABASE_POOL_SIZE: "101" }, "NSGFW_DATABASE_POOL_SIZE"],
    [{ NSGFW_PREVIEW_DEBOUNCE_MS: "2001" }, "NSGFW_PREVIEW_DEBOUNCE_MS"],
    [{ NSGFW_PREVIEW_DEBOUNCE_MS: "-1" }, "NSGFW_PREVIEW_DEBOUNCE_MS"],
    [{ NSGFW_PREVIEW_DEBOUNCE_MS: "1.5" }, "NSGFW_PREVIEW_DEBOUNCE_MS"],
  ] as const)
    expect(() => readConfig([], { ...databaseEnv, ...env }), message).toThrow(
      message,
    );
});

it("rejects unsupported roles, missing connections and invalid listener configuration", () => {
  expect(() => readConfig(["--role", "other"], databaseEnv)).toThrow();
  expect(() => readConfig([], {})).toThrow("DATABASE_URL");
  expect(() => readConfig([], { ...databaseEnv, APP_PORT: "8081" })).toThrow(
    "differ",
  );
  expect(() =>
    readConfig([], { ...databaseEnv, HEALTH_PORT: "65536" }),
  ).toThrow("port");
});

it("serves status-only probes and keeps liveness independent of the database", async () => {
  const check = vi.fn<() => Promise<boolean>>();
  const health = buildHealthServer(check);
  try {
    check
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    for (const expected of [503, 503, 200]) {
      const { statusCode, body } = await health.inject("/readyz");
      expect([statusCode, body]).toEqual([expected, ""]);
    }
    const live = await health.inject("/livez");
    expect([live.statusCode, live.body]).toEqual([200, ""]);
    expect(check).toHaveBeenCalledTimes(3);
    expect((await health.inject("/")).statusCode).toBe(404);
  } finally {
    await health.close();
  }
});

describe("web serving", () => {
  let root: string;
  let app: Awaited<ReturnType<typeof buildAppServer>>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "nsgfw-web-"));
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "index.html"), "<title>Web build</title>");
    await writeFile(join(root, "assets", "app.js"), "export {};");
    app = await buildAppServer(root);
  });
  afterAll(async () => {
    try {
      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serves the built index, client routes and assets", async () => {
    for (const url of ["/", "/rules?view=all"]) {
      const response = await app.inject({
        url,
        headers: { accept: "text/html" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("<title>Web build</title>");
    }
    expect((await app.inject("/assets/app.js")).body).toBe("export {};");
  });

  it("serves a signed-out session and refuses sign-in without an identity provider", async () => {
    const status = await app.inject("/api/session");
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({
      status: "signed-out",
      signInAvailable: false,
    });
    for (const url of ["/auth/login", "/auth/callback?code=synthetic"]) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(503);
      expect(response.headers.location).toBeUndefined();
      expect(response.cookies).toHaveLength(0);
    }
  });

  it("keeps API, probe and missing asset requests outside the SPA fallback", async () => {
    for (const url of [
      "/api",
      "/api/rules",
      "/auth/missing",
      "/livez",
      "/readyz",
      "/assets/missing",
      "/missing.js",
    ]) {
      expect(
        (await app.inject({ url, headers: { accept: "text/html" } }))
          .statusCode,
      ).toBe(404);
    }
    expect(
      (
        await app.inject({
          url: "/rules",
          headers: { accept: "application/json" },
        })
      ).statusCode,
    ).toBe(404);
  });
});

it("validates configured Tool paths before starting the worker", () => {
  expect(readToolPathsConfig(undefined)).toBeUndefined();
  expect(() => readToolPathsConfig("[]")).toThrow("NSGFW_TOOL_PATHS");
  expect(() =>
    readToolPathsConfig('[{"source":{"address":"10.0.0.0/8"}}]'),
  ).toThrow("NSGFW_TOOL_PATHS");
  const path = {
    source: { address: "10.0.0.1" },
    destination: { address: "10.1.0.22", managedNsgId: "dns" },
    protocol: "tcp",
    port: 53,
  };
  for (const address of ["10.0.0.1", "10.0.0.0/24"]) {
    const flows = [{ ...path, source: { address } }];
    expect(readToolPathsConfig(JSON.stringify(flows))).toEqual(flows);
  }
  for (const invalid of [
    { ...path, source: { address: "10.0.0.0/33" } },
    { ...path, source: { address: "10.0.0.1/24" } },
    { ...path, destination: { address: "10.0.0.0/24" } },
  ])
    expect(() => readToolPathsConfig(JSON.stringify([invalid]))).toThrow(
      "NSGFW_TOOL_PATHS",
    );
});

it.each([
  ["192.0.2.9", "2001:db8::1", false],
  ["::ffff:192.0.2.9", "192.0.2.10", false],
  ["192.0.2.0/24", "2001:db8::1", false],
  ["2001:db8::/64", "192.0.2.10", false],
  ["192.0.2.9/24", "192.0.2.10", false],
  ["2001:db8::1", "2001:db8::/64", false],
  ["192.0.2.0/24", "192.0.2.10", true],
  ["2001:db8::/64", "::ffff:192.0.2.10", true],
  ["::192.0.2.8", "2001:db8::1", true],
] as const)(
  "validates Tool path %s to %s (valid %s)",
  (source, destination, valid) => {
    const paths = [
      {
        source: { address: source },
        destination: { address: destination },
        protocol: "tcp",
        port: 443,
      },
    ];
    expect(toolPathsSchema.safeParse(paths).success).toBe(valid);
    expect(
      adminToolPathsSchema.safeParse({ revision: 0, additions: paths }).success,
    ).toBe(valid);
    const configured = () => readToolPathsConfig(JSON.stringify(paths));
    if (valid) expect(configured()).toEqual(paths);
    else expect(configured).toThrow("NSGFW_TOOL_PATHS");
  },
);
