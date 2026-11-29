import type { TokenCredential } from "@azure/identity";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import type {
  FlowDays,
  FlowDirection,
  FlowReader,
  TrafficFlow,
} from "@nsgfw/model";
import { AzureReadError, record, retryDelay, type AzureRead } from "./read.js";
import {
  flowConfiguration,
  requiredString,
  subnetParts,
  workspaceCustomerId,
} from "./flow-logs.js";

const rowLimit = 500;
const flowTable = "NTANetAnalytics";
const columns = [
  "source",
  "destination",
  "sourceHere",
  "destinationHere",
  "protocol",
  "port",
  "allowed",
  "count",
  "lastSeen",
  "aclGroup",
  "aclRule",
  "networkGroups",
];
function query(
  subnetId: string,
  logIds: string[],
  direction: FlowDirection,
  days: FlowDays,
) {
  const { subscription, subnet } = subnetParts(subnetId);
  const side = (s: string) =>
    `(${s}Subscription =~ ${JSON.stringify(subscription)} and ${s}Subnet =~ ${JSON.stringify(subnet)})`;
  return `${flowTable}
| where SubType =~ "FlowLog" and FlowEndTime between (ago(${String(days)}d) .. now())
| where FlowLogResourceId in~ (${logIds.map((id) => JSON.stringify(id)).join(",")})
| extend sourceHere=${side("Src")}, destinationHere=${side("Dest")}
| where ${direction === "inbound" ? "destinationHere and FlowDirection in~ ('I','Inbound')" : "sourceHere and FlowDirection in~ ('O','Outbound')"}
| where FlowStatus in~ ("A","D","Allowed","Denied")
| extend allowed=FlowStatus in~ ("A","Allowed")
| project source=iff(isempty(SrcIp),SrcPublicIps,SrcIp), destination=iff(isempty(DestIp),DestPublicIps,DestIp),
    sourceHere,destinationHere,protocol=L4Protocol,port=DestPort,allowed,
    count=iff(allowed,coalesce(AllowedInFlows,0)+coalesce(AllowedOutFlows,0),coalesce(DeniedInFlows,0)+coalesce(DeniedOutFlows,0)),
    lastSeen=FlowEndTime,aclGroup=AclGroup,aclRule=AclRule,networkGroups=${direction === "inbound" ? "DestNetworkGroups" : "SrcNetworkGroups"}
| top ${String(rowLimit + 1)} by lastSeen desc`;
}
function string(value: unknown) {
  if (typeof value !== "string") throw new Error("Invalid traffic record.");
  return value;
}
function confirmsTableAccess(
  result: Record<string, unknown>,
  workspace: string,
) {
  if (result.permissions === undefined) return false;
  // The permission report lists accessible workspaces and their denied tables.
  const { dataSources } = record(result.permissions);
  if (!Array.isArray(dataSources)) return false;
  const matches = dataSources
    .map(record)
    .filter(
      (source) =>
        typeof source.resourceId === "string" &&
        source.resourceId.toLowerCase() === workspace,
    );
  const [source] = matches;
  if (!source || matches.length !== 1) return false;
  const { denyTables } = source;
  return (
    denyTables === undefined ||
    (Array.isArray(denyTables) &&
      denyTables.every(
        (name: unknown) =>
          typeof name === "string" &&
          name.trim() !== "" &&
          !name.includes("*") &&
          name
            .trim()
            .toLowerCase()
            .replace(/^tables\./, "") !== flowTable.toLowerCase(),
      ))
  );
}
function parse(body: unknown, nics: Map<string, string[]>) {
  const result = record(body);
  if (result.error) {
    const error = JSON.stringify(result.error);
    throw new AzureReadError(
      /InsufficientAccess|Forbidden|AuthorizationFailed|Unauthorized/i.test(
        error,
      )
        ? 403
        : 502,
    );
  }
  if (!Array.isArray(result.tables)) throw new Error("Missing traffic table.");
  const table = record(
    result.tables.find((t) => record(t).name === "PrimaryResult"),
  );
  if (!Array.isArray(table.columns) || !Array.isArray(table.rows))
    throw new Error("Incomplete traffic table.");
  const names = table.columns.map((c) => requiredString(record(c).name));
  if (
    !columns.every((c) => names.includes(c)) ||
    new Set(names).size !== names.length
  )
    throw new Error("Invalid traffic columns.");
  return table.rows.map((values: unknown): TrafficFlow => {
    if (!Array.isArray(values) || values.length !== names.length)
      throw new Error("Incomplete traffic record.");
    const row: Record<string, unknown> = Object.fromEntries(
      names.map((n, i) => [n, values[i]]),
    );
    const { sourceHere, destinationHere, allowed, port, count } = row;
    if (
      typeof sourceHere !== "boolean" ||
      typeof destinationHere !== "boolean" ||
      typeof allowed !== "boolean" ||
      (port !== null &&
        (typeof port !== "number" ||
          !Number.isInteger(port) ||
          port < 0 ||
          port > 65535)) ||
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0
    )
      throw new Error("Invalid traffic measurements.");
    const group = string(row.aclGroup ?? "");
    const interfaces = nics.get(group.toLowerCase()) ?? [];
    const networkGroups = string(row.networkGroups ?? "")
      .toLowerCase()
      .split(/[,;|]/)
      .map((g) => g.trim());
    const avnm =
      group.toLowerCase().includes("/networkmanagers/") ||
      (Boolean(group) && networkGroups.includes(group.toLowerCase()));
    // Public endpoint fields may contain more than one IP plus per-IP counters.
    const addresses = (value: unknown) =>
      string(value ?? "")
        .split(/[\s,;]+/)
        .map((part) => part.split("|")[0])
        .filter(Boolean)
        .join(", ");
    return {
      source: addresses(row.source),
      destination: addresses(row.destination),
      sourceHere,
      destinationHere,
      protocol: string(row.protocol),
      port,
      allowed,
      count,
      lastSeen: new Date(requiredString(row.lastSeen)).toISOString(),
      aclGroup: group,
      aclRule: string(row.aclRule ?? ""),
      layer: avnm ? "avnm" : interfaces.length ? "nic" : null,
      interfaces,
    };
  });
}
export function trafficAnalytics(
  credential: TokenCredential,
  read: AzureRead,
  send: typeof fetch = fetch,
): FlowReader {
  return {
    async read(target, direction, days) {
      try {
        const { logs, partial, nicGroups } = await flowConfiguration(
          read,
          target.subnetId,
        );
        if (!logs.length) return { status: "unconfigured" };
        const workspaces = new Map<string, string[]>();
        for (const log of logs) {
          const workspace = requiredString(log.workspace).toLowerCase();
          workspaces.set(workspace, [
            ...(workspaces.get(workspace) ?? []),
            log.id,
          ]);
        }
        const token = await credential.getToken(
          "https://api.loganalytics.io/.default",
          { abortSignal: AbortSignal.timeout(15000) },
        );
        if (!token) return { status: "noAccess" };
        const rows: TrafficFlow[] = [];
        for (const [workspace, ids] of workspaces) {
          const guid = await workspaceCustomerId(read, workspace);
          const response = await send(
            "https://api.loganalytics.azure.com/v1/workspaces/" +
              guid +
              "/query",
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(30000),
              headers: {
                authorization: "Bearer " + token.token,
                "content-type": "application/json",
                prefer: "wait=20, include-permissions=true",
              },
              body: JSON.stringify({
                query: query(target.subnetId, ids, direction, days),
                timespan: "P" + String(days) + "D",
              }),
            },
          );
          const retryAfter = response.headers.get("Retry-After");
          if (retryAfter && [429, 503].includes(response.status))
            throw new AzureReadDeferred(
              "Traffic Analytics deferred the query.",
              retryDelay(retryAfter, 0),
            );
          if (!response.ok) throw new AzureReadError(response.status);
          const result = record(await response.json());
          const workspaceRows = parse(result, nicGroups);
          if (!workspaceRows.length && !confirmsTableAccess(result, workspace))
            return { status: "noAccess" };
          rows.push(...workspaceRows);
        }
        rows.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
        return {
          status: "ready",
          rows: rows.slice(0, rowLimit),
          newest: rows[0]?.lastSeen ?? null,
          intervals: [...new Set(logs.map((l) => l.interval))].sort(
            (a, b) => a - b,
          ),
          filtered: partial || logs.some((l) => l.filtered),
          truncated: rows.length > rowLimit,
        };
      } catch (error) {
        if (error instanceof AzureReadDeferred)
          return {
            status: "busy",
            retryAfterSeconds: Math.max(1, Math.ceil(error.retryMs / 1000)),
          };
        if (
          error instanceof AzureReadError &&
          [401, 403].includes(error.status)
        )
          return { status: "noAccess" };
        if (error instanceof AzureReadError && error.status === 429)
          return { status: "busy" };
        return { status: "unavailable" };
      }
    },
  };
}
