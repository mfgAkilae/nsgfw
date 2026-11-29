import {
  checkHosting,
  type HostingResource,
  type Revision,
} from "./hosting-fixture.js";
import { it } from "vitest";
import { nightlyContext, nightlyCredential } from "./nightly-context.js";

it.skipIf(process.env.NSGFW_AZURE_NIGHTLY !== "1")(
  "binds each serving revision to its successful database migration",
  async () => {
    const { tenant, subscription } = nightlyContext(process.env);
    const group = process.env.NSGFW_TEST_RESOURCE_GROUP;
    const name = process.env.NSGFW_HOSTING_NAME;
    const images = process.env.NSGFW_HOSTING_IMAGE?.split(",") ?? [];
    const runs = process.env.NSGFW_HOSTING_EXECUTION?.split(",") ?? [];
    const host = process.env.NSGFW_HOSTING_DATABASE_HOST;
    const generation = process.env.NSGFW_HOSTING_DATABASE_GENERATION;
    if (
      !group ||
      !/^nsgfw-nightly-[a-z0-9-]+$/.test(group) ||
      !name ||
      !/^[a-z0-9-]+$/.test(name) ||
      !host ||
      !/^[a-z0-9-]+\.postgres\.database\.azure\.com$/.test(host) ||
      !generation ||
      !images.length ||
      images.length !== runs.length ||
      new Set(images).size !== images.length ||
      images.some(
        (image) => !/^ghcr\.io\/[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(image),
      ) ||
      runs.some((run) => !/^[a-z0-9-]+$/.test(run))
    )
      throw new Error("Invalid protected hosting fixture");
    const credential = nightlyCredential(
      tenant,
      process.env.ARM_CLIENT_ID ?? "",
    );
    const token = await credential.getToken(
      "https://management.azure.com/.default",
    );
    const base = `https://management.azure.com/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.App`;
    const api = "?api-version=2025-01-01";
    async function read<T>(url: string) {
      const response = await fetch(url, {
        headers: { Authorization: "Bearer " + token.token },
        redirect: "error",
      });
      if (!response.ok)
        throw new Error(
          "Hosting fixture read failed " + String(response.status),
        );
      return (await response.json()) as T;
    }
    const executions = new Map<string, HostingResource>();
    for (const [i, image] of images.entries()) {
      const run = runs[i];
      if (!run) throw new Error("Missing release execution");
      executions.set(
        image,
        (
          await read<{ properties: HostingResource }>(
            `${base}/jobs/${name}-migrate/executions/${run}${api}`,
          )
        ).properties,
      );
    }
    const collection = `${base}/containerApps/${name}/revisions`;
    const revisions: Revision[] = [];
    let next: string | undefined = collection + api;
    const visited = new Set<string>();
    while (next) {
      if (!next.startsWith(collection + "?") || visited.has(next))
        throw new Error("Invalid revision continuation");
      visited.add(next);
      const page: { value: Revision[]; nextLink?: string } = await read(next);
      revisions.push(...page.value);
      next = page.nextLink;
    }
    checkHosting(revisions, executions, host, generation);
  },
);
