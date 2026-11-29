// One invocation on each protected runner. Only public response metadata leaves it.
import { get } from "node:https";
import { Buffer } from "node:buffer";
import { connect, isIPv4 } from "node:net";
import { pathToFileURL, URL } from "node:url";

export const profiles = ["private", "public-allowed", "public-denied"];

function request(url, getResponse) {
  return new Promise((resolve, reject) => {
    const req = getResponse(
      url,
      {
        agent: false,
        family: 4,
        rejectUnauthorized: true,
        signal: globalThis.AbortSignal.timeout(10000),
      },
      (res) => {
        const peer = res.socket.remoteAddress;
        const chunks = [];
        let bytes = 0;
        res.on("error", reject);
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > 65536)
            req.destroy(new Error("Unexpectedly large ingress response"));
          else chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({
            peer,
            status: res.statusCode,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
  });
}

export function closedPort(peer, port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: peer, port, family: 4 });
    socket.on("connect", () => {
      socket.destroy();
      reject(new Error("Health port reachable from ingress network"));
    });
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve("timeout");
    });
    socket.on("error", (err) => {
      if (err.code === "ECONNREFUSED" || err.code === "ETIMEDOUT")
        resolve(err.code);
      else reject(err);
    });
  });
}

export async function probe(
  profile,
  origin,
  getResponse = get,
  checkPort = closedPort,
) {
  if (!profiles.includes(profile))
    throw new Error("Unknown runner perspective");
  const responses = [];
  for (const path of ["/api/session", "/livez", "/readyz"]) {
    const { peer, status, body } = await request(
      new URL(path, origin),
      getResponse,
    );
    if (!isIPv4(peer) || (responses.length && peer !== responses[0].peer))
      throw new Error("Inconsistent ingress peer");
    const denied = profile === "public-denied";
    if (status !== (denied ? 403 : path === "/api/session" ? 200 : 404))
      throw new Error("Unexpected HTTP status at " + path);
    if (!denied && path === "/api/session") {
      const session = JSON.parse(body);
      if (session.status !== "signed-out" || session.signInAvailable !== true)
        throw new Error("Unexpected application at ingress");
    }
    responses.push({
      path,
      peer,
      status,
      ...(!denied && path === "/api/session" && { signedOut: true }),
    });
  }
  const healthPort = await checkPort(responses[0].peer, 8081);
  return { profile, origin, responses, healthPort };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [profile, origin] = process.argv.slice(2);
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    url.port ||
    !url.hostname.endsWith(".azurecontainerapps.io")
  )
    throw new Error("Expected the protected Azure Container Apps HTTPS origin");
  const {
    GITHUB_REPOSITORY: repository,
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_SHA: sha,
    RUNNER_NAME: runner,
  } = process.env;
  if (
    repository !== "mfgAkilae/nsgfw" ||
    !run ||
    !attempt ||
    !sha ||
    !runner ||
    process.env.GITHUB_REF !== "refs/heads/main"
  )
    throw new Error("Missing protected runner context");
  console.log(
    JSON.stringify({
      ...(await probe(profile, origin)),
      run,
      attempt,
      sha,
      runner,
    }),
  );
}
