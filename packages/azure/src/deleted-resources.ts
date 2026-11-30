import { arm, AzureReadError, type AzureRead } from "./read.js";

const member =
  /^\/subscriptions\/[\da-f-]{36}\/resourcegroups\/[^/]+\/providers\/microsoft\.network\/(?:networkinterfaces|privateendpoints)\/[^/]+$/i;

/** The network interfaces and private endpoints an ARM GET reports as gone.
 * Resource Graph can omit an existing resource, so only a 404 proves a
 * deletion. A 403, a 5xx, a timeout or an exhausted read budget proves
 * nothing. */
export async function deletedResources(
  read: AzureRead,
  ids: readonly string[],
) {
  const deleted: string[] = [];
  for (const id of ids) {
    if (!member.test(id) || id.split("/").some((p) => p === "." || p === ".."))
      continue;
    try {
      await read(new URL(arm + id + "?api-version=2026-01-01"));
    } catch (error) {
      if (error instanceof AzureReadError && error.status === 404)
        deleted.push(id);
    }
  }
  return deleted;
}
