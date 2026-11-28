import { NetworkManagementClient } from "@azure/arm-network";
import { it } from "vitest";
import { nightlyContext, nightlyCredential } from "./nightly-context.js";
import { exerciseNsg } from "./isolated-nsg.js";

it.skipIf(process.env.NSGFW_AZURE_NIGHTLY !== "1")(
  "creates, reads and deletes a private fixture NSG with the nightly principal",
  async () => {
    const { tenant, subscription } = nightlyContext(process.env);
    const group = process.env.NSGFW_TEST_RESOURCE_GROUP;
    const location = process.env.NSGFW_TEST_REGION;
    const clientId = process.env.ARM_CLIENT_ID;
    if (
      !group ||
      !/^nsgfw-nightly-[a-z0-9-]{1,60}$/.test(group) ||
      !location ||
      !clientId
    )
      throw new Error("Missing nightly resource group, region or principal.");
    const groupId =
      "/subscriptions/" + subscription + "/resourceGroups/" + group;
    const api = new NetworkManagementClient(
      nightlyCredential(tenant, clientId),
      subscription,
    ).networkSecurityGroups;
    await exerciseNsg(
      {
        async read(name) {
          try {
            return await api.get(group, name);
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              "statusCode" in error &&
              error.statusCode === 404 &&
              "code" in error &&
              error.code === "ResourceNotFound"
            )
              return undefined;
            throw error;
          }
        },
        async create(name, value) {
          await api.createOrUpdate(group, name, value);
        },
        async remove(name) {
          await api.delete(group, name);
        },
      },
      groupId,
      location,
    );
  },
  240000,
);
