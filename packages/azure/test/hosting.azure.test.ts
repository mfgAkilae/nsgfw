import { hostingArmBases } from "./hosting-profiles.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  checkHosting,
  type HostingResource,
  type Revision,
} from "./hosting-fixture.js";
import {
  checkNetwork,
  type NetworkApp,
  type NetworkEnvironment,
  type Receipt,
} from "./hosting-network.js";
import { it } from "vitest";
import { nightlyContext, nightlyCredential } from "./nightly-context.js";

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error("Missing protected hosting setting " + key);
  return value;
}

it.skipIf(process.env.NSGFW_AZURE_NIGHTLY !== "1")(
  "verifies both hosting profiles from their protected network perspectives",
  async () => {
    const { tenant, subscription } = nightlyContext(process.env);
    const bases = hostingArmBases(
      subscription,
      required("NSGFW_TEST_RESOURCE_GROUP"),
      required("NSGFW_HOSTING_PUBLIC_RESOURCE_GROUP"),
    );
    const privateName = required("NSGFW_HOSTING_PRIVATE_NAME");
    const publicName = required("NSGFW_HOSTING_PUBLIC_NAME");
    if (
      required("NSGFW_HOSTING_DATABASE_HOST") ===
        required("NSGFW_HOSTING_PUBLIC_DATABASE_HOST") ||
      privateName !== required("NSGFW_HOSTING_NAME") ||
      privateName === publicName
    )
      throw new Error("Invalid hosting fixture pair");
    const directory = required("NSGFW_HOSTING_NETWORK_EVIDENCE_DIR");
    const context = {
      run: required("GITHUB_RUN_ID"),
      attempt: required("GITHUB_RUN_ATTEMPT"),
      sha: required("GITHUB_SHA"),
    };
    const api = "?api-version=2025-01-01";
    const credential = nightlyCredential(tenant, required("ARM_CLIENT_ID"));
    const token = await credential.getToken(
      "https://management.azure.com/.default",
    );
    async function read<T>(url: string) {
      const response = await fetch(url, {
        headers: { Authorization: "Bearer " + token.token },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok)
        throw new Error(
          "Hosting fixture read failed " + String(response.status),
        );
      return (await response.json()) as T;
    }
    const runnerNames = new Set<string>();
    for (const internal of [true, false]) {
      const base = internal ? bases.private : bases.public;
      const name = internal ? privateName : publicName;
      const prefix = internal ? "NSGFW_HOSTING_" : "NSGFW_HOSTING_PUBLIC_";
      const images = required(prefix + "IMAGE").split(",");
      const runs = required(prefix + "EXECUTION").split(",");
      const host = required(prefix + "DATABASE_HOST");
      const generation = required(prefix + "DATABASE_GENERATION");
      if (
        !/^[a-z0-9-]+$/.test(name) ||
        !/^[a-z0-9-]+\.postgres\.database\.azure\.com$/.test(host) ||
        images.length !== runs.length ||
        new Set(images).size !== images.length ||
        images.some(
          (image) =>
            !/^ghcr\.io\/[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(image),
        ) ||
        runs.some((run) => !/^[a-z0-9-]+$/.test(run))
      )
        throw new Error("Invalid protected release configuration");
      const executions = new Map<string, HostingResource>();
      for (const [i, image] of images.entries()) {
        const run = runs[i];
        if (!run) throw new Error("Missing migration execution");
        executions.set(
          image,
          (
            await read<{ properties: HostingResource }>(
              `${base}/jobs/${name}-migrate/executions/${run}${api}`,
            )
          ).properties,
        );
      }
      const appUrl = `${base}/containerApps/${name}`;
      const app = await read<NetworkApp>(appUrl + api);
      const environmentId =
        app.properties.environmentId ?? app.properties.managedEnvironmentId;
      const envName = environmentId?.split("/").at(-1);
      const environmentUrl = `${base}/managedEnvironments/${envName ?? ""}`;
      if (
        !envName ||
        !/^[a-z0-9-]+$/.test(envName) ||
        new URL(environmentUrl).pathname.toLowerCase() !==
          environmentId?.toLowerCase()
      )
        throw new Error("Unexpected managed environment");
      const environment = await read<NetworkEnvironment>(environmentUrl + api);
      const collection = appUrl + "/revisions";
      const revisions: Revision[] = [];
      const visited = new Set<string>();
      let next: string | undefined = collection + api;
      while (next) {
        if (!next.startsWith(collection + "?") || visited.has(next))
          throw new Error("Invalid revision continuation");
        visited.add(next);
        const page: { value: Revision[]; nextLink?: string } = await read(next);
        revisions.push(...page.value);
        next = page.nextLink;
      }
      checkHosting(revisions, executions, host, generation);
      const receipts: Receipt[] = [];
      for (const profile of internal
        ? ["private"]
        : ["public-allowed", "public-denied"]) {
        const report = JSON.parse(
          await readFile(join(directory, profile + ".json"), "utf8"),
        ) as Receipt;
        if (report.profile !== profile)
          throw new Error("Runner perspective mismatch");
        if (runnerNames.has(report.runner))
          throw new Error(
            "Each network perspective requires a separate protected runner",
          );
        runnerNames.add(report.runner);
        receipts.push(report);
      }
      checkNetwork(
        name,
        internal,
        app,
        environment,
        revisions,
        internal ? [] : required("NSGFW_HOSTING_PUBLIC_CIDRS").split(","),
        receipts,
        context,
      );
    }
  },
  90000,
);
