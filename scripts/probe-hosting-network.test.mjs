import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createServer as createSecureServer,
  get as httpsGet,
} from "node:https";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { test } from "node:test";
import { probe, closedPort } from "./probe-hosting-network.mjs";

test("ingress observations require the application or a positive access denial", async () => {
  let mode = "allowed";
  const server = createServer((req, res) => {
    if (mode === "denied") res.writeHead(403).end();
    else if (req.url === "/api/session")
      res
        .writeHead(200)
        .end(
          mode === "other"
            ? "{}"
            : JSON.stringify({ status: "signed-out", signInAvailable: true }),
        );
    else res.writeHead(mode === "leak" ? 200 : 404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  const blocked = async () => "ECONNREFUSED";
  try {
    for (const profile of ["private", "public-allowed"]) {
      const result = await probe(profile, origin, get, blocked);
      assert.deepEqual(
        result.responses.map((r) => r.status),
        [200, 404, 404],
      );
    }
    await assert.rejects(closedPort("127.0.0.1", port), /reachable/);
    mode = "denied";
    await probe("public-denied", origin, get, blocked);
    await assert.rejects(probe("public-allowed", origin, get, blocked));
    mode = "leak";
    await assert.rejects(probe("private", origin, get, blocked));
    mode = "other";
    await assert.rejects(probe("private", origin, get, blocked));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  await assert.rejects(probe("public-denied", origin, get, blocked));
});

test("a TLS failure cannot stand in for an ingress denial", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hosting-peer-"));
  try {
    const key = join(directory, "key"),
      cert = join(directory, "cert");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=other.invalid",
        "-addext",
        "subjectAltName=DNS:other.invalid",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    const ca = readFileSync(cert);
    const server = createSecureServer(
      { key: readFileSync(key), cert: ca },
      (_req, res) => res.writeHead(403).end(),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = "https://127.0.0.1:" + server.address().port;
      await assert.rejects(probe("public-denied", origin), {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
      });
      const trusted = (url, options, callback) =>
        httpsGet(url, { ...options, ca }, callback);
      await assert.rejects(probe("public-denied", origin, trusted), {
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
