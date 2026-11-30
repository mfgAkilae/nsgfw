import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  fixtureExitCode,
  fixtureStartupMs,
  fixtureTimeoutMs,
  stopFixtureServer,
} from "../../../e2e/fixture-process.js";
import { withFixtureSchemaLock } from "../../../e2e/fixture-schema.js";
import { openDatabase } from "../src/index.js";

it("keeps a sibling fixture schema visible throughout migration introspection", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for database tests.");
  const owner = openDatabase(url, "migrate");
  const bounded = new URL(url);
  bounded.searchParams.set(
    "options",
    [bounded.searchParams.get("options"), "-c lock_timeout=250ms"]
      .filter(Boolean)
      .join(" "),
  );
  const cleanup = openDatabase(bounded.href, "migrate");
  const sibling = "browser_test_" + randomUUID().replaceAll("-", "");
  const drop = () =>
    withFixtureSchemaLock(cleanup, "drop", (transaction) =>
      transaction.schema.dropSchema(sibling).cascade().execute(),
    );
  try {
    await owner.schema.createSchema(sibling).execute();
    await owner.schema
      .withSchema(sibling)
      .createTable("marker")
      .addColumn("id", "integer")
      .execute();
    await withFixtureSchemaLock(owner, "migrate", async () => {
      // Pin the same catalog snapshot that a single getTables query would
      // see, then force the sibling's normal cleanup into that window.
      await owner
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (snapshot) => {
          expect(await snapshot.introspection.getSchemas()).toContainEqual({
            name: sibling,
          });
          const [attempt] = await Promise.allSettled([drop()]);
          expect(await snapshot.introspection.getTables()).toContainEqual(
            expect.objectContaining({ schema: sibling, name: "marker" }),
          );
          expect(attempt).toMatchObject({
            status: "rejected",
            reason: { code: "55P03" },
          });
        });
    });
    await drop();
    expect(await owner.introspection.getSchemas()).not.toContainEqual({
      name: sibling,
    });
  } finally {
    try {
      await owner.schema.dropSchema(sibling).ifExists().cascade().execute();
    } finally {
      await Promise.all([owner.destroy(), cleanup.destroy()]);
    }
  }
});

function startSettingsFixture(
  schema: string,
  probe: string,
  inherited = process.env,
) {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(inherited).filter(
        ([key]) => key.toUpperCase() !== "NSGFW_FIXTURE_API_URL",
      ),
    ),
    SETTINGS_PORT: process.env.SHUTDOWN_FIXTURE_PORT ?? "18146",
    NSGFW_FIXTURE_SCHEMA: schema,
  };
  const child = fork("e2e/identity-server.ts", ["--settings"], {
    execArgv: ["--import", "data:text/javascript," + encodeURIComponent(probe)],
    env,
    stdio: ["pipe", "ignore", "inherit", "ipc"],
  });
  const closed = fixtureExitCode(child);
  const nextMessage = () =>
    Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(fixtureStartupMs) }),
      closed.then((code) => {
        throw new Error(`Fixture exited before message (${String(code)})`);
      }),
    ]);
  return { child, closed, nextMessage };
}

it("finishes one blocked schema drop when IPC stop and SIGTERM overlap", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for database tests.");
  const owner = openDatabase(url, "migrate");
  const schema = "browser_shutdown_" + randomUUID().replaceAll("-", "");
  // Windows terminates Node immediately for an OS-level SIGTERM. Dispatch the
  // same Node event there so both platforms can exercise the graceful handler.
  const { child, closed, nextMessage } = startSettingsFixture(
    schema,
    `
    process.once("SIGTERM", () => process.send("signal received"));
    if (process.platform === "win32") process.on("message", (message) => {
      if (message === "test SIGTERM") process.emit("SIGTERM", "SIGTERM");
    });
  `,
  );
  try {
    expect((await nextMessage())[0]).toBe(schema);
    let stopping: Promise<number | null> | undefined;
    await withFixtureSchemaLock(owner, "migrate", async (holder) => {
      const { pid } = await holder
        .selectNoFrom((eb) => eb.fn<number>("pg_backend_pid").as("pid"))
        .executeTakeFirstOrThrow();
      stopping = stopFixtureServer(child, closed);
      await expect
        .poll(async () => {
          const { rows } = await sql`select pid from pg_stat_activity
            where ${pid}::int = any(pg_blocking_pids(pid))`.execute(owner);
          return rows.length;
        })
        .toBe(1);
      const received = nextMessage();
      if (process.platform === "win32") child.send("test SIGTERM");
      else child.kill("SIGTERM");
      expect((await received)[0]).toBe("signal received");
    });
    expect(await stopping).toBe(0);
    expect(await owner.introspection.getSchemas()).not.toContainEqual({
      name: schema,
    });
  } finally {
    child.kill("SIGKILL");
    await closed;
    try {
      await owner.schema.dropSchema(schema).ifExists().cascade().execute();
    } finally {
      await owner.destroy();
    }
  }
}, 60_000);

it("drops its schema and exits normally when the parent disconnects at readiness", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for database tests.");
  const db = openDatabase(url, "migrate");
  const schema = "browser_readiness_" + randomUUID().replaceAll("-", "");
  // Stop inside the readiness send until the parent has closed its end of
  // the IPC pipe. Node still sees connected=true when it performs the write.
  const { child, closed, nextMessage } = startSettingsFixture(
    schema,
    `
    import { readSync } from "node:fs";
    const send = process.send.bind(process);
    process.send = (message, ...args) => {
      if (message === process.env.NSGFW_FIXTURE_SCHEMA) {
        send("sending readiness");
        const byte = Buffer.alloc(1);
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + ${String(fixtureStartupMs)};
        for (;;) {
          try {
            if (readSync(0, byte, 0, 1, null) !== 1)
              throw new Error("Missing readiness release");
            break;
          } catch (error) {
            if (error.code !== "EAGAIN" || Date.now() >= deadline) throw error;
            // Darwin pipes can be nonblocking. Keep IPC callbacks paused until release.
            Atomics.wait(sleeper, 0, 0, 10);
          }
        }
      }
      return send(message, ...args);
    };
  `,
    { ...process.env, nsgfw_fixture_api_url: "http://127.0.0.1:1" },
  );
  try {
    expect((await nextMessage())[0]).toBe("sending readiness");
    expect(await db.introspection.getSchemas()).toContainEqual({
      name: schema,
    });
    const disconnected = once(child, "disconnect");
    child.disconnect();
    await disconnected;
    const exited = once(child, "exit", {
      signal: AbortSignal.timeout(fixtureStartupMs),
    });
    if (!child.stdin) throw new Error("Missing fixture stdin");
    child.stdin.end("x");
    expect((await exited)[0]).toBe(0);
    expect(await db.introspection.getSchemas()).not.toContainEqual({
      name: schema,
    });
  } finally {
    child.kill("SIGKILL");
    await closed;
    try {
      await db.schema.dropSchema(schema).ifExists().cascade().execute();
    } finally {
      await db.destroy();
    }
  }
}, 60_000);

it("allows a full sibling startup before forcing an unresponsive child to exit", async () => {
  const child = spawn(
    process.execPath,
    ["-e", 'process.on("message", message => process.send(message))'],
    {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    },
  );
  const closed = fixtureExitCode(child);
  const received = once(child, "message", {
    signal: AbortSignal.timeout(fixtureStartupMs),
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const stopped = stopFixtureServer(child, closed);
    expect((await received)[0]).toBe("stop");
    vi.advanceTimersByTime(fixtureStartupMs);
    expect(child.killed).toBe(false);
    const remainingAfterSetup = fixtureTimeoutMs - fixtureStartupMs;
    vi.advanceTimersByTime(remainingAfterSetup - fixtureStartupMs - 1);
    expect(child.killed).toBe(true);
    await stopped;
  } finally {
    vi.useRealTimers();
    child.kill("SIGKILL");
    await closed;
  }
});
