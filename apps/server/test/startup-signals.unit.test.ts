import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The image runs node as PID 1, and Linux ignores SIGTERM for PID 1 without a
// handler. `docker stop` must end the migrate role and a starting runtime at
// once, not after its timeout with SIGKILL.
it("handles SIGTERM while the migrate role waits for its first database round trip", () => {
  const script = `
    process.argv = [process.argv[0], "index.js", "--role", "migrate"];
    process.env.DATABASE_URL = "postgresql://nsgfw@127.0.0.1:1/unreachable";
    const { main } = await import("./dist/index.js");
    void main().catch(() => undefined);
    setImmediate(() => {
      console.log("SIGTERM handlers: " + process.listenerCount("SIGTERM"));
      process.exit(0);
    });`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 20000,
    },
  );
  expect(child.stdout, child.stderr).toContain("SIGTERM handlers: 1");
}, 30000);
