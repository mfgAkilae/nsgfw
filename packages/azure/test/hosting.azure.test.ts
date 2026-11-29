import { checkHosting, type HostingResource } from "./hosting-fixture.js";
import { it } from "vitest";
import { nightlyContext, nightlyCredential } from "./nightly-context.js";

it.skipIf(process.env.NSGFW_AZURE_NIGHTLY !== "1")(
  "serves the release whose migration succeeded in the hosting fixture",
  async () => {
    const { tenant, subscription } = nightlyContext(process.env);
    const group = process.env.NSGFW_TEST_RESOURCE_GROUP;
    const name = process.env.NSGFW_HOSTING_NAME;
    const image = process.env.NSGFW_HOSTING_IMAGE;
    const run = process.env.NSGFW_HOSTING_EXECUTION;
    if (
      !group ||
      !/^nsgfw-nightly-[a-z0-9-]+$/.test(group) ||
      !name ||
      !/^[a-z0-9-]+$/.test(name) ||
      !run ||
      !/^[a-z0-9-]+$/.test(run) ||
      !image ||
      !/^ghcr\.io\/[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(image)
    )
      throw new Error(
        "Configure the protected hosting fixture and release digest.",
      );
    const credential = nightlyCredential(
      tenant,
      process.env.ARM_CLIENT_ID ?? "",
    );
    const token = await credential.getToken(
      "https://management.azure.com/.default",
    );
    const base = `https://management.azure.com/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.App`;
    async function read(path: string) {
      const response = await fetch(`${base}/${path}?api-version=2025-01-01`, {
        headers: { Authorization: "Bearer " + token.token },
        redirect: "error",
      });
      if (!response.ok)
        throw new Error(
          `Hosting fixture read failed: ${String(response.status)}`,
        );
      const result = (await response.json()) as { properties: HostingResource };
      return result.properties;
    }
    await checkHosting(read, name, run, image);
  },
);
