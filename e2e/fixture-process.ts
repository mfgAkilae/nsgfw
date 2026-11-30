import type { ChildProcess } from "node:child_process";

export const fixtureStartupMs = 30_000;
// A sibling can spend its entire startup budget holding the shared schema
// lock. Allow time on either side to drain the child and finish its own DROP.
const forceExitAfterMs = fixtureStartupMs + 10_000;
// Playwright charges setup and teardown to the same fixture timeout slot.
export const fixtureTimeoutMs = fixtureStartupMs + forceExitAfterMs + 5_000;

export function fixtureExitCode(server: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    // A parent-side IPC disconnect can suppress close even after exit.
    // A spawn failure, on the other hand, can close without an exit event.
    server.once("exit", resolve);
    server.once("close", resolve);
  });
}

export async function stopFixtureServer(
  server: ChildProcess,
  stopped: Promise<number | null>,
) {
  function signalIfDisconnected() {
    // On Windows SIGTERM forcibly terminates Node. The child handles IPC
    // disconnect itself, so keep its full cleanup window on that platform.
    if (process.platform !== "win32") server.kill("SIGTERM");
  }
  const watchdog = setTimeout(() => server.kill("SIGKILL"), forceExitAfterMs);
  try {
    if (server.connected) {
      server.send("stop", (error) => {
        if (error) signalIfDisconnected();
      });
    } else {
      signalIfDisconnected();
    }
    return await stopped;
  } finally {
    clearTimeout(watchdog);
  }
}
