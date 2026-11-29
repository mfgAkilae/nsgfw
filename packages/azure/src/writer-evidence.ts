import type {
  ReadRepositoryWriters,
  ReadWriterEvidence,
  WriterFinding,
  WriterSource,
} from "@nsgfw/model";
import { subscriptionId } from "@nsgfw/model/environments";
import { arm, record, type AzureRead } from "./read.js";
import { type deploymentArm } from "./arm-deployment.js";

function value(field: unknown) {
  return typeof field === "string" && field.trim() ? field.trim() : undefined;
}

export function writerEvidence(
  read: AzureRead,
  resources: Pick<ReturnType<typeof deploymentArm>, "get">,
  ownActors: readonly string[],
  repository?: ReadRepositoryWriters,
): ReadWriterEvidence {
  const own = new Set(ownActors.map((actor) => actor.toLowerCase()));
  return async (target) => {
    const subnet = target.subnetId.toLowerCase();
    const nsg = target.nsgId?.toLowerCase();
    const vnet = subnet.split("/subnets/")[0] ?? "";
    const ids = [subnet, vnet, ...(nsg ? [nsg] : [])];
    const subscription = subscriptionId.parse(subnet.split("/")[2]);
    if (!vnet || ids.some((id) => id.split("/")[2] !== subscription))
      throw new Error("Invalid Handover scope.");
    const related = (id: string) =>
      ids.includes(id) || (!!nsg && id.startsWith(nsg + "/securityrules/"));
    const until = new Date();
    const since = new Date(until.getTime() - 14 * 86400000);
    const recognizedActor = (actor: string | undefined) =>
      actor &&
      !["system", "unknown", "unspecified"].includes(actor.toLowerCase());
    const observe = async (
      source: WriterSource,
      inspect: (findings: WriterFinding[]) => Promise<boolean>,
    ) => {
      const findings: WriterFinding[] = [];
      const complete = await inspect(findings).catch(() => false);
      return {
        source,
        status: complete ? ("complete" as const) : ("unknown" as const),
        findings,
      };
    };
    const sources = await Promise.all([
      observe("markers", async (findings) => {
        // The VNet holds tags for an inline subnet declaration. ARM subnets have no tags.
        const results = await Promise.allSettled(
          [vnet, ...(nsg ? [nsg] : [])].map(async (resourceId) => {
            let complete = true;
            const resource = await (
              resourceId === vnet
                ? read(new URL(resourceId + "?api-version=2025-05-01", arm))
                : resources.get(resourceId)
            ).catch(() => null);
            if (!resource || value(resource.id)?.toLowerCase() !== resourceId)
              return false;
            const tags = Object.entries(record(resource.tags ?? {}));
            const owners = tags.filter(
              ([tag]) => tag.toLowerCase() === "nsgfw-managed-by",
            );
            const isOwn =
              resourceId === nsg &&
              target.ownNsg &&
              owners.length === 1 &&
              value(owners[0]?.[1])?.toLowerCase() ===
                target.instanceId.toLowerCase();
            for (const [tag, raw] of tags) {
              const marker = tag.toLowerCase();
              if (marker !== "managed-by" && !marker.startsWith("nsgfw-"))
                continue;
              if (isOwn && marker.startsWith("nsgfw-")) continue;
              if (typeof raw !== "string") {
                complete = false;
                continue;
              }
              findings.push({ resourceId, operation: marker, value: raw });
            }
            return complete;
          }),
        );
        return results.every(
          (result) => result.status === "fulfilled" && result.value,
        );
      }),
      observe("resourceChanges", async (findings) => {
        const query = `resourcechanges
| extend target=tolower(tostring(properties.targetResourceId)), at=todatetime(properties.changeAttributes.timestamp)
| where at between (datetime(${since.toISOString()}) .. datetime(${until.toISOString()}))
| where target in (${ids.map((id) => JSON.stringify(id)).join(",")})${nsg ? " or target startswith " + JSON.stringify(nsg + "/securityrules/") : ""}
| project id, target, at, actor=tostring(properties.changeAttributes.changedBy), operation=tostring(properties.changeAttributes.operation), client=tostring(properties.changeAttributes.clientType)
| union (ResourceContainers | where type =~ 'microsoft.resources/subscriptions' | project id, target='', at=datetime(null), actor='', operation='', client='')
| order by id asc`;
        const page = await read(
          new URL(
            "/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01",
            arm,
          ),
          {
            subscriptions: [subscription],
            query,
            options: {
              resultFormat: "objectArray",
              allowPartialScopes: false,
              $top: 1000,
            },
          },
        );
        if (
          page.error ||
          !Array.isArray(page.data) ||
          page.count !== page.data.length ||
          !page.data.some(
            (row: unknown) =>
              value(record(row).id)?.toLowerCase() ===
              "/subscriptions/" + subscription,
          )
        )
          return false;
        let complete =
          page.totalRecords === page.count &&
          String(page.resultTruncated) === "false" &&
          page.$skipToken == null;
        for (const item of page.data) {
          const row = record(item);
          const recordId = value(row.id);
          if (recordId?.toLowerCase() === "/subscriptions/" + subscription)
            continue;
          const resourceId = value(row.target)?.toLowerCase();
          const actor = value(row.actor),
            at = value(row.at),
            operation = value(row.operation),
            client = value(row.client);
          if (
            !resourceId ||
            !related(resourceId) ||
            !recordId ||
            !at ||
            !Number.isFinite(Date.parse(at))
          ) {
            complete = false;
            continue;
          }
          if (actor && own.has(actor.toLowerCase())) continue;
          if (!recognizedActor(actor)) complete = false;
          findings.push({
            resourceId,
            value: actor ?? "",
            at,
            recordId,
            ...(operation && { operation }),
            ...(client && { client }),
          });
        }
        return complete;
      }),
      observe("activityLog", async (findings) => {
        const path =
          "/subscriptions/" +
          subscription +
          "/providers/Microsoft.Insights/eventtypes/management/values";
        const groups = new Set(ids.map((id) => id.split("/")[4] ?? ""));
        const results = await Promise.allSettled(
          [...groups].map(async (group) => {
            let complete = true;
            if (!/^[\p{L}\p{N}_.()-]+$/u.test(group))
              throw new Error("Invalid resource group.");
            const endpoint = new URL(path, arm);
            endpoint.searchParams.set("api-version", "2015-04-01");
            endpoint.searchParams.set(
              "$filter",
              `eventTimestamp ge '${since.toISOString()}' and eventTimestamp le '${until.toISOString()}' and resourceGroupName eq '${group}'`,
            );
            const visited = new Set<string>();
            let next: URL | undefined = endpoint;
            while (next) {
              if (
                next.origin !== arm ||
                next.pathname.toLowerCase() !== path.toLowerCase() ||
                next.username ||
                next.password ||
                next.hash ||
                visited.has(next.href) ||
                visited.size >= 10
              ) {
                complete = false;
                break;
              }
              visited.add(next.href);
              const page = await read(next);
              if (!Array.isArray(page.value))
                throw new Error("Incomplete Activity Log.");
              for (const item of page.value) {
                const event = record(item);
                const resourceId = value(event.resourceId)?.toLowerCase();
                if (!resourceId) {
                  complete = false;
                  continue;
                }
                if (!related(resourceId) || resourceId.split("/")[4] !== group)
                  continue;
                const status = value(
                  record(event.status ?? {}).value,
                )?.toLowerCase();
                const operation =
                  value(record(event.authorization ?? {}).action) ??
                  value(record(event.operationName ?? {}).value);
                if (!status || !operation) {
                  complete = false;
                  continue;
                }
                if (
                  status !== "succeeded" ||
                  !/\/(write|delete)$/i.test(operation)
                )
                  continue;
                const actor = value(event.caller),
                  at = value(event.eventTimestamp),
                  recordId = value(event.eventDataId);
                const claims = record(event.claims ?? {});
                if (
                  [
                    actor,
                    value(claims.appid),
                    value(
                      claims[
                        "http://schemas.microsoft.com/identity/claims/objectidentifier"
                      ],
                    ),
                  ].some((actor) => actor && own.has(actor.toLowerCase()))
                )
                  continue;
                if (
                  !recognizedActor(actor) ||
                  !at ||
                  !recordId ||
                  !Number.isFinite(Date.parse(at))
                )
                  complete = false;
                findings.push({
                  resourceId,
                  value: actor ?? "",
                  operation,
                  ...(at && { at }),
                  ...(recordId && { recordId }),
                });
              }
              if (page.nextLink != null && !value(page.nextLink))
                throw new Error("Incomplete Activity Log.");
              next =
                typeof page.nextLink === "string"
                  ? new URL(page.nextLink)
                  : undefined;
            }
            return complete;
          }),
        );
        return results.every(
          (result) => result.status === "fulfilled" && result.value,
        );
      }),
    ]);
    if (repository)
      sources.push(
        await repository(target).catch(() => ({
          source: "repository",
          status: "unknown",
          findings: [],
        })),
      );
    return sources;
  };
}
