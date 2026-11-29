import { strict as assert } from "node:assert";
import { isIPv4 } from "node:net";
import type { Revision } from "./hosting-fixture.js";

interface Probe {
  type: string;
  httpGet?: { port: number; path: string; scheme?: string };
}
interface NetworkRevision extends Revision {
  properties: Revision["properties"] & {
    replicas?: number;
    template?: {
      containers: { name: string; image: string; probes?: Probe[] }[];
    };
  };
}
interface Ingress {
  fqdn: string;
  external: boolean;
  allowInsecure?: boolean;
  targetPort: number;
  additionalPortMappings?: unknown[];
  ipSecurityRestrictions?: { action: string; ipAddressRange: string }[];
}
export interface NetworkApp {
  properties: {
    environmentId?: string;
    managedEnvironmentId?: string;
    configuration: { ingress: Ingress };
  };
}
export interface NetworkEnvironment {
  properties: {
    staticIp: string;
    defaultDomain: string;
    vnetConfiguration: { internal?: boolean };
  };
}
export interface Receipt {
  profile: string;
  origin: string;
  run: string;
  attempt: string;
  sha: string;
  runner: string;
  responses: { path: string; peer: string; status: number }[];
  healthPort: string;
}
export type Run = Pick<Receipt, "run" | "attempt" | "sha">;

export function checkNetwork(
  name: string,
  internal: boolean,
  app: NetworkApp,
  environment: NetworkEnvironment,
  revisions: NetworkRevision[],
  cidrs: string[],
  receipts: Receipt[],
  context: Run,
) {
  const ingress = app.properties.configuration.ingress;
  const env = environment.properties;
  assert.equal(env.vnetConfiguration.internal, internal);
  assert.ok(isIPv4(env.staticIp));
  assert.ok(env.defaultDomain.endsWith(".azurecontainerapps.io"));
  assert.equal(ingress.fqdn, name + "." + env.defaultDomain);
  assert.equal(ingress.external, true);
  assert.equal(ingress.allowInsecure, false);
  assert.equal(ingress.targetPort, 8080);
  assert.equal(ingress.additionalPortMappings?.length ?? 0, 0);
  const rules = ingress.ipSecurityRestrictions ?? [];
  assert.ok(rules.every((rule) => rule.action === "Allow"));
  assert.deepEqual(
    rules.map((rule) => rule.ipAddressRange).sort(),
    internal ? [] : [...cidrs].sort(),
  );
  if (!internal)
    assert.ok(
      cidrs.length &&
        cidrs.every((cidr) => {
          const [ip, prefix, ...rest] = cidr.split("/");
          return (
            ip &&
            isIPv4(ip) &&
            prefix &&
            /^([1-9]|[12][0-9]|3[0-2])$/.test(prefix) &&
            !rest.length
          );
        }),
    );
  const serving = revisions.filter(
    (r) => (r.properties.trafficWeight ?? 0) > 0,
  );
  assert.equal(
    serving.reduce((total, r) => total + (r.properties.trafficWeight ?? 0), 0),
    100,
  );
  for (const { properties: r } of serving) {
    assert.ok(r.active && r.healthState === "Healthy" && (r.replicas ?? 0) > 0);
    const containers = r.template?.containers;
    assert.equal(containers?.length, 1);
    const probes = (containers[0] as { probes?: Probe[] } | undefined)?.probes;
    for (const [type, path] of [
      ["Liveness", "/livez"],
      ["Readiness", "/readyz"],
    ]) {
      const matches = probes?.filter((p) => p.type === type);
      assert.equal(matches?.length, 1);
      const http = matches[0]?.httpGet;
      assert.ok(
        http &&
          http.path === path &&
          http.port === 8081 &&
          (http.scheme ?? "HTTP") === "HTTP",
      );
    }
  }
  const profiles = internal ? ["private"] : ["public-allowed", "public-denied"];
  assert.deepEqual(receipts.map((report) => report.profile).sort(), profiles);
  assert.equal(new Set(receipts.map((r) => r.runner)).size, profiles.length);
  for (const report of receipts) {
    assert.ok(context.run && context.attempt && context.sha && report.runner);
    assert.equal(report.run, context.run);
    assert.equal(report.attempt, context.attempt);
    assert.equal(report.sha, context.sha);
    assert.equal(report.origin, "https://" + ingress.fqdn);
    const denied = report.profile === "public-denied";
    assert.deepEqual(
      report.responses,
      ["/api/session", "/livez", "/readyz"].map((path, i) => ({
        path,
        peer: env.staticIp,
        status: denied ? 403 : i === 0 ? 200 : 404,
        ...(!denied && i === 0 && { signedOut: true }),
      })),
    );
    assert.ok(
      ["ECONNREFUSED", "ETIMEDOUT", "timeout"].includes(report.healthPort),
    );
  }
}
