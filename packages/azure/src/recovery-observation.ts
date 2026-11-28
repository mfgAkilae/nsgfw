import type { TokenCredential } from "@azure/identity";
import { arm, record, type AzureRead } from "./read.js";

const guid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
// Query the whole accessible tenant, including lost onboardings outside the restored
// catalog. Subscription witnesses detect silently omitted known subscriptions.
export function recoveryObservation(
  credential: TokenCredential,
  read: AzureRead,
  tenant: string,
) {
  return async (instance: string, subscriptions: string[]) => {
    if (!guid.test(instance)) throw new Error("Invalid Instance ID");
    const token = await credential.getToken(arm + "/.default");
    const payload = token?.token.split(".")[1];
    const claims =
      payload &&
      record(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    if (
      !claims ||
      typeof claims.oid !== "string" ||
      !guid.test(claims.oid) ||
      claims.tid !== tenant
    )
      throw new Error("Cannot identify the Tool principal");
    const response = await read(
      new URL(
        "/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01",
        arm,
      ),
      {
        query: `Resources
| where type in~ ('microsoft.network/networksecuritygroups','microsoft.network/applicationsecuritygroups')
| extend markers=parse_json(tolower(tostring(tags)))
| where tostring(markers['nsgfw-managed-by']) == '${instance.toLowerCase()}'
| extend versionText=tostring(markers['nsgfw-version'])
| extend version=tolong(versionText)
| summarize highest=max(version), invalid=countif(isnull(version) or tostring(version)!=versionText or version<0)
| extend witnesses=dynamic([])
| union (ResourceContainers | where type =~ 'microsoft.resources/subscriptions' | summarize witnesses=make_set(tolower(subscriptionId)) | extend highest=long(0), invalid=long(0))`,
        options: { resultFormat: "objectArray", allowPartialScopes: false },
      },
    );
    if (
      (response.resultTruncated !== "false" &&
        response.resultTruncated !== false) ||
      response.$skipToken ||
      !Array.isArray(response.data) ||
      response.data.length !== 2 ||
      response.count !== 2 ||
      response.totalRecords !== 2
    )
      throw new Error("Incomplete Recovery observation");
    const rows = response.data.map(record);
    const visible = new Set(
      rows.flatMap((r) => {
        if (
          !Array.isArray(r.witnesses) ||
          !r.witnesses.every(
            (s: unknown): s is string => typeof s === "string" && guid.test(s),
          )
        )
          throw Error("Invalid subscription witnesses");
        return r.witnesses;
      }),
    );
    if (
      subscriptions.some((s) => !visible.has(s.toLowerCase())) ||
      rows.some(
        (r) =>
          r.invalid !== 0 ||
          !(
            r.highest === null ||
            (typeof r.highest === "number" &&
              Number.isSafeInteger(r.highest) &&
              r.highest >= 0)
          ),
      )
    )
      throw new Error("Incomplete Recovery scope or Version");
    return {
      objectId: claims.oid.toLowerCase(),
      highest: Math.max(...rows.map((r) => Number(r.highest))),
    };
  };
}
