import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { checkNetwork } from "./hosting-network.js";

function fixture(internal = false) {
  const domain = "fixture.azurecontainerapps.io",
    name = "app",
    fqdn = name + "." + domain,
    peer = "10.0.0.4";
  const cidrs = ["192.0.2.1/32"];
  const app = {
    properties: {
      configuration: {
        ingress: {
          fqdn,
          external: true,
          allowInsecure: false,
          targetPort: 8080,
          ipSecurityRestrictions: internal
            ? []
            : [{ action: "Allow", ipAddressRange: cidrs[0] ?? "" }],
        },
      },
    },
  };
  const env = {
    properties: {
      staticIp: peer,
      defaultDomain: domain,
      vnetConfiguration: { internal },
    },
  };
  const probes = [
    { type: "Readiness", httpGet: { port: 8081, path: "/readyz" } },
    { type: "Liveness", httpGet: { port: 8081, path: "/livez" } },
  ];
  const revisions = [
    {
      name: "rev",
      properties: {
        replicas: 1,
        active: true,
        trafficWeight: 100,
        healthState: "Healthy",
        template: { containers: [{ name: "nsgfw", image: "release", probes }] },
      },
    },
  ];
  const context = { run: "1", attempt: "2", sha: "abc" };
  const reports = (
    internal ? ["private"] : ["public-allowed", "public-denied"]
  ).map((profile) => ({
    ...context,
    profile,
    runner: "runner-" + profile,
    origin: "https://" + fqdn,
    healthPort: "ECONNREFUSED",
    responses: ["/api/session", "/livez", "/readyz"].map((path, i) => ({
      path,
      peer,
      status: profile === "public-denied" ? 403 : i === 0 ? 200 : 404,
      ...(profile !== "public-denied" && i === 0 && { signedOut: true }),
    })),
  }));
  return {
    app,
    env,
    probes,
    reports,
    check: () => {
      checkNetwork(
        name,
        internal,
        app,
        env,
        revisions,
        cidrs,
        reports,
        context,
      );
    },
  };
}
it("accepts both ingress profiles with complete same-run evidence", () => {
  fixture(true).check();
  fixture().check();
});
it("rejects a wrong scope, app port, filter or health probe", () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => {
      f.env.properties.vnetConfiguration.internal = true;
    },
    (f: ReturnType<typeof fixture>) => {
      f.app.properties.configuration.ingress.targetPort = 8081;
    },
    (f: ReturnType<typeof fixture>) => {
      f.app.properties.configuration.ingress.ipSecurityRestrictions = [];
    },
    (f: ReturnType<typeof fixture>) => {
      f.probes.splice(1);
    },
    (f: ReturnType<typeof fixture>) => {
      for (const p of f.probes) p.httpGet.port = 8080;
    },
    (f: ReturnType<typeof fixture>) => {
      for (const p of f.probes) p.httpGet.path = "/";
    },
  ]) {
    const f = fixture();
    mutate(f);
    expect(f.check).toThrow();
  }
});
it("rejects incomplete, stale, wrong-peer and same-runner evidence", () => {
  for (const bad of [
    "missing",
    "stale",
    "peer",
    "runner",
    "origin",
    "denial",
  ]) {
    const f = fixture();
    if (bad === "missing") f.reports.pop();
    for (const r of f.reports) {
      if (bad === "stale") r.attempt = "1";
      if (bad === "runner") r.runner = "same";
      if (bad === "origin") r.origin = "https://other.example";
      for (const response of r.responses) {
        if (bad === "peer") response.peer = "10.0.0.5";
        if (bad === "denial" && r.profile === "public-denied")
          response.status = 200;
      }
    }
    expect(f.check).toThrow();
  }
});
it("checks the HTTP and TLS client against loopback peers", () => {
  execFileSync(
    process.execPath,
    [
      "--test",
      fileURLToPath(
        new URL(
          "../../../scripts/probe-hosting-network.test.mjs",
          import.meta.url,
        ),
      ),
    ],
    { timeout: 15000 },
  );
}, 20000);
