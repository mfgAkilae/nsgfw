import type { TokenCredential } from "@azure/identity";
import { AzureReadDeferred } from "@nsgfw/model/inventory";
import type {
  FlowDays,
  FlowDirection,
  FlowReader,
  RuleHitReader,
  TrafficFlow,
} from "@nsgfw/model";
import { AzureReadError, record, retryDelay, type AzureRead } from "./read.js";
import {
  flowConfiguration,
  requiredString,
  shortResource,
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
function resultRows(body: unknown, columns: readonly string[]) {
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
  return table.rows.map((values: unknown): Record<string, unknown> => {
    if (!Array.isArray(values) || values.length !== names.length)
      throw new Error("Incomplete traffic record.");
    return Object.fromEntries(names.map((n, i) => [n, values[i]]));
  });
}

function parse(body: unknown, nics: Map<string, string[]>) {
  return resultRows(body, columns).map((row): TrafficFlow => {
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

export function trafficRuleHits(
  credential: TokenCredential,
  read: AzureRead,
  send: typeof fetch = fetch,
): RuleHitReader {
  return async (targets, days, end) => {
    const workspaces = new Map<
      string,
      { filters: string[]; groups: Map<string, string> }
    >();
    const completeGroups: string[] = [];
    let unread = 0;
    for (const target of targets) {
      let configuration;
      try {
        configuration = await flowConfiguration(read, target.subnetId, false);
      } catch (error) {
        // A deleted subnet or a missing role lasts until a person acts. Without
        // rows and coverage, the hits of this Zone alone are unknown. Any other
        // failure can pass, and the caller keeps its last measurement.
        if (
          !(error instanceof AzureReadError) ||
          ![403, 404].includes(error.status) ||
          ++unread === targets.length
        )
          throw error;
        continue;
      }
      const { logs, partial } = configuration;
      const group = target.managedNsgId.toLowerCase();
      const short = shortResource(group);
      const { subscription, subnet } = subnetParts(target.subnetId);
      const side = (name: string) =>
        `(${name}Subscription =~ ${JSON.stringify(subscription)} and ${name}Subnet =~ ${JSON.stringify(subnet)})`;
      const grouped = new Map<string, string[]>();
      for (const log of logs) {
        const workspace = requiredString(log.workspace).toLowerCase();
        grouped.set(workspace, [...(grouped.get(workspace) ?? []), log.id]);
      }
      if (logs.length && !partial && !logs.some((log) => log.filtered))
        completeGroups.push(group);
      for (const [workspace, ids] of grouped) {
        const filter = `(AclGroup in~ (${JSON.stringify(short)},${JSON.stringify(group)}) and
          FlowLogResourceId in~ (${ids.map((id) => JSON.stringify(id)).join(",")}) and
          ((${side("Src")} and FlowDirection in~ ("O","Outbound")) or
           (${side("Dest")} and FlowDirection in~ ("I","Inbound"))))`;
        const branch = workspaces.get(workspace) ?? {
          filters: [],
          groups: new Map<string, string>(),
        };
        branch.filters.push(filter);
        branch.groups.set(short, group);
        branch.groups.set(group, group);
        workspaces.set(workspace, branch);
      }
    }
    if (!workspaces.size) return { rows: [], completeGroups: [] };
    if (workspaces.size > 100) throw new Error("Too many flow workspaces.");
    const start = new Date(end.getTime() - days * 86400000).toISOString();
    const stop = end.toISOString();
    const branches: string[] = [];
    let primary: string | undefined;
    for (const [workspace, { filters }] of workspaces) {
      const guid = await workspaceCustomerId(read, workspace);
      primary ??= guid;
      branches.push(`(workspace("${guid}").${flowTable}
        | where SubType =~ "FlowLog" and FlowEndTime between (datetime(${start}) .. datetime(${stop}))
        | where FlowStatus in~ ("A","D","Allowed","Denied") and (${filters.join(" or ")})
        | project group=tolower(AclGroup), aclRule=tolower(AclRule), first=FlowStartTime, last=FlowEndTime, intervalStart=FlowIntervalStartTime, intervalEnd=FlowIntervalEndTime,
          hits=iff(FlowStatus in~ ("A","Allowed"),coalesce(AllowedInFlows,0)+coalesce(AllowedOutFlows,0),coalesce(DeniedInFlows,0)+coalesce(DeniedOutFlows,0)),
          workspace=${JSON.stringify(workspace)})`);
    }
    if (!primary) throw new Error("Missing primary workspace.");
    const token = await credential.getToken(
      "https://api.loganalytics.io/.default",
      {
        abortSignal: AbortSignal.timeout(15000),
      },
    );
    if (!token) throw new AzureReadError(403);
    const response = await send(
      "https://api.loganalytics.azure.com/v1/workspaces/" + primary + "/query",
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
          timespan: start + "/" + stop,
          query: `union ${branches.join(",\n")}
          | summarize count=sum(hits), oldest=min(first), newest=max(last), intervalStart=min(intervalStart), intervalEnd=max(intervalEnd), incomplete=countif(isnull(intervalStart) or isnull(intervalEnd) or isnull(first) or first > last or intervalStart > intervalEnd) by group, aclRule, workspace`,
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
    const origins = new Set<string>();
    const rows = resultRows(result, [
      "group",
      "aclRule",
      "count",
      "oldest",
      "newest",
      "workspace",
      "intervalStart",
      "intervalEnd",
      "incomplete",
    ]).map((row) => {
      const workspace = requiredString(row.workspace);
      const aclGroup = workspaces
        .get(workspace)
        ?.groups.get(requiredString(row.group));
      const { count } = row;
      if (
        !aclGroup ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        throw new Error("Invalid Rule hits result.");
      const oldest =
        row.oldest === null
          ? start
          : new Date(requiredString(row.oldest)).toISOString();
      const newest = new Date(requiredString(row.newest)).toISOString();
      if (newest > stop || newest < oldest)
        throw new Error("Rule hits outside query window.");
      origins.add(workspace);
      const intervalStart =
        row.incomplete === 0
          ? new Date(requiredString(row.intervalStart)).toISOString()
          : "";
      const intervalEnd =
        row.incomplete === 0
          ? new Date(requiredString(row.intervalEnd)).toISOString()
          : "";
      return {
        workspace,
        aclGroup,
        aclRule: string(row.aclRule),
        count,
        oldest,
        newest,
        intervalStart,
        intervalEnd,
      };
    });
    for (const workspace of workspaces.keys())
      if (
        (!origins.has(workspace) || result.permissions !== undefined) &&
        !confirmsTableAccess(result, workspace)
      )
        throw new AzureReadError(403);
    return { rows, completeGroups };
  };
}
