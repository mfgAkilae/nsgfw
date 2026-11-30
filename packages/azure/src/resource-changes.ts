import { subscriptionId } from "@nsgfw/model/environments";
import { arm, record, type AzureRead } from "./read.js";

const endpoint = new URL(
  "/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01",
  arm,
);

export async function changedNetworkResources(
  read: AzureRead,
  subscriptions: readonly string[],
  since: Date,
  until: Date,
) {
  const resources = new Set<string>();
  const query = `resourcechanges
| extend target = tolower(tostring(properties.targetResourceId)), changedAt = todatetime(properties.changeAttributes.timestamp)
| where changedAt between (datetime(${since.toISOString()}) .. datetime(${until.toISOString()}))
| where tostring(properties.targetResourceType) in~ ('microsoft.network/networksecuritygroups','microsoft.network/networksecuritygroups/securityrules','microsoft.network/applicationsecuritygroups','microsoft.network/networkinterfaces')
| project id, target
| order by id asc`;
  for (let i = 0; i < subscriptions.length; i += 200) {
    const batch = subscriptions
      .slice(i, i + 200)
      .map((id) => subscriptionId.parse(id));
    const allowed = new Set(batch);
    const tokens = new Set<string>();
    let token: string | undefined;
    let received = 0;
    do {
      const page = await read(endpoint, {
        subscriptions: batch,
        query,
        options: {
          resultFormat: "objectArray",
          allowPartialScopes: false,
          $top: 1000,
          ...(token && { $skipToken: token }),
        },
      });
      if (
        page.error ||
        !Array.isArray(page.data) ||
        page.count !== page.data.length
      )
        throw new Error("Incomplete Resource Graph changes.");
      for (const item of page.data) {
        const { target } = record(item);
        if (typeof target !== "string")
          throw new Error("Missing change target.");
        const id = target.toLowerCase().split("/securityrules/")[0];
        if (!id || !allowed.has(id.split("/")[2] ?? ""))
          throw new Error("Change outside the requested subscriptions.");
        resources.add(id);
      }
      received += page.data.length;
      const next = page.$skipToken;
      if (
        next == null &&
        String(page.resultTruncated) === "false" &&
        received === page.totalRecords
      )
        break;
      if (
        typeof next !== "string" ||
        !next ||
        tokens.has(next) ||
        tokens.size >= 1000 ||
        !page.data.length
      )
        throw new Error("Incomplete Resource Graph changes.");
      tokens.add(next);
      token = next;
    } while (token);
  }
  return resources;
}
