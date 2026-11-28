import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { buildAppServer } from "../apps/server/dist/http.js";
import { migrate, openDatabase } from "../packages/db/dist/index.js";

const origin = "http://127.0.0.1:18082";
const issuer = "http://127.0.0.1:18083";
const tenantId = randomUUID();
const identities = new Map(
  ["/admin", "/guest", "/setup"].map((path) => [path, randomUUID()] as const),
);
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error("DATABASE_URL is required for browser tests.");

interface Authorization {
  state: string;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
}

const requests = new Map<string, Authorization>();
const grants = new Map<
  string,
  Authorization & { isAdmin: boolean; objectId: string }
>();

// Only this test process injects a local identity provider into the real app.
const provider = createServer((req, res) => {
  const url = new URL(req.url ?? "/", issuer);
  const state = url.searchParams.get("state") ?? "";
  const request = requests.get(state);
  if (!request || req.method !== "GET") {
    res.writeHead(400).end();
    return;
  }
  if (url.pathname === "/choose") {
    const query = new URLSearchParams({ state }).toString();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<a href="/admin?${query}">Test administrator</a>
             <a href="/editor?${query}">Test Rule editor</a>
             <a href="/guest?${query}">Test guest</a>
             <a href="/setup?${query}">Environment administrator</a>`);
    return;
  }
  const objectId =
    url.pathname === "/editor" ? randomUUID() : identities.get(url.pathname);
  if (!objectId) {
    res.writeHead(404).end();
    return;
  }
  requests.delete(state);
  const code = randomUUID();
  grants.set(code, {
    ...request,
    isAdmin: url.pathname !== "/guest",
    objectId,
  });
  const callback = new URL(request.redirectUri);
  callback.search = new URLSearchParams({ code, state }).toString();
  res.writeHead(302, { Location: callback.href }).end();
});

const db = openDatabase(databaseUrl, "migrate");
await migrate(db);
const app = await buildAppServer(undefined, {
  db,
  origin,
  tenantId,
  azure: {
    verifySubscription: () => Promise.resolve(),
    groupInventory: () => Promise.reject(new Error("No group fixture")),
    permissions: () =>
      Promise.resolve([
        {
          actions: ["*"],
          notActions: [],
          dataActions: [],
          notDataActions: [],
          conditional: false,
          flowTableCondition: false,
        },
      ]),
  },
  accessContact: "access@example.test",
  identityProvider: {
    authorizationUrl(request) {
      requests.set(request.state, request);
      const url = new URL("/choose", issuer);
      url.searchParams.set("state", request.state);
      return Promise.resolve(url.href);
    },
    async redeem({ code, codeVerifier, nonce, state, redirectUri }) {
      const grant = grants.get(code);
      grants.delete(code);
      const challenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
      if (
        !grant ||
        grant.state !== state ||
        grant.nonce !== nonce ||
        grant.redirectUri !== redirectUri ||
        grant.codeChallenge !== challenge
      ) {
        throw new Error("Invalid fixture grant");
      }
      return Promise.resolve({
        tenantId,
        objectId: grant.objectId,
        displayName: grant.isAdmin ? "Test administrator" : "Test guest",
        roles: grant.isAdmin ? ["InstanceAdmin"] : [],
      });
    },
  },
});

provider.listen(18083, "127.0.0.1");
await app.listen({ host: "127.0.0.1", port: 18082 });

async function stop() {
  provider.close();
  await app.close();
  await db.destroy();
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
