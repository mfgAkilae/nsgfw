import { randomUUID } from "node:crypto";
import type { NetworkSecurityGroup } from "@azure/arm-network";

interface Operations {
  read(name: string): Promise<NetworkSecurityGroup | undefined>;
  create(name: string, value: NetworkSecurityGroup): Promise<void>;
  remove(name: string): Promise<void>;
}

/** A failed create may have reached ARM. Re-read ownership even on that path. */
export async function exerciseNsg(
  ops: Operations,
  groupId: string,
  region: string,
) {
  const marker = randomUUID(),
    name = "nsgfw-nightly-" + marker;
  const expectedId = (
    groupId +
    "/providers/Microsoft.Network/networkSecurityGroups/" +
    name
  ).toLowerCase();
  const owns = (observed: NetworkSecurityGroup) =>
    observed.id?.toLowerCase() === expectedId &&
    observed.tags?.["nsgfw-nightly-fixture"] === marker;
  if (await ops.read(name)) throw new Error("Nightly NSG name already exists.");
  async function cleanup() {
    const current = await ops.read(name);
    if (!current) return;
    if (!owns(current))
      throw new Error(
        "Nightly NSG ownership differs. Inspect resource " + name + ".",
      );
    await ops.remove(name);
    if (await ops.read(name))
      throw new Error("Nightly NSG still exists after delete: " + name);
  }
  try {
    await ops.create(name, {
      location: region,
      tags: { "nsgfw-nightly-fixture": marker },
      securityRules: [],
    });
    const actual = await ops.read(name);
    if (
      !actual ||
      !owns(actual) ||
      actual.provisioningState !== "Succeeded" ||
      actual.location?.toLowerCase() !== region.toLowerCase()
    )
      throw new Error("Unexpected result reading the created nightly NSG.");
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Nightly verification and ownership-checked cleanup failed for " + name,
        { cause: cleanupError },
      );
    }
    throw error;
  }
  await cleanup();
}
