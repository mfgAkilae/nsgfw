import { isIP } from "node:net";
import type { ArmMemberEvidence } from "@nsgfw/model/inventory";
import { arm, AzureReadError, record, type AzureRead } from "./read.js";

const resource =
  /^\/subscriptions\/[\da-f-]{36}\/resourcegroups\/[^/]+\/providers\/microsoft\.network\/(networkinterfaces|privateendpoints|applicationsecuritygroups)\/[^/]+$/i;
/** A 404 with another code, such as SubscriptionNotFound, proves nothing. */
const notFound = new Set(["ResourceNotFound", "ResourceGroupNotFound"]);

/** The ASGs on a network interface's IPv4 IP configurations, or undefined
 * when the body does not show every IP configuration completely. */
function ipv4Asgs(body: Record<string, unknown>) {
  try {
    const configs = record(body.properties).ipConfigurations;
    if (!Array.isArray(configs) || !configs.length) return undefined;
    const asgs = new Set<string>();
    for (const item of configs) {
      const config = record(record(item).properties);
      const address = config.privateIPAddress;
      const groups = config.applicationSecurityGroups ?? [];
      if (typeof address !== "string" || !isIP(address)) return undefined;
      if (!Array.isArray(groups)) return undefined;
      if (isIP(address) !== 4) continue;
      for (const group of groups) {
        const id = record(group).id;
        if (typeof id !== "string") return undefined;
        asgs.add(id.toLowerCase());
      }
    }
    return [...asgs].sort();
  } catch {
    return undefined;
  }
}

/** What ARM GETs prove about network interfaces, private endpoints and ASGs
 * that a Resource Graph read lacks. Resource Graph can omit an existing
 * resource, so only ResourceNotFound or ResourceGroupNotFound proves a
 * deletion, and only a network interface ARM returns proves which ASGs it
 * left. A 403, a 5xx, another 404, a timeout or an exhausted read budget
 * proves nothing. */
export async function armMemberEvidence(
  read: AzureRead,
  ids: readonly string[],
): Promise<ArmMemberEvidence> {
  const evidence: ArmMemberEvidence = { deleted: [], ipv4Asgs: {} };
  for (const id of ids) {
    const type = resource.exec(id)?.[1]?.toLowerCase();
    if (!type || id.split("/").some((p) => p === "." || p === "..")) continue;
    try {
      const body = await read(new URL(arm + id + "?api-version=2026-01-01"));
      const asgs = type === "networkinterfaces" ? ipv4Asgs(body) : undefined;
      if (asgs) evidence.ipv4Asgs[id] = asgs;
    } catch (error) {
      if (
        error instanceof AzureReadError &&
        error.status === 404 &&
        error.code !== undefined &&
        notFound.has(error.code)
      )
        evidence.deleted.push(id);
    }
  }
  return evidence;
}
