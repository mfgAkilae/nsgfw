import { FlowRuleAction } from "./FlowRuleAction.js";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useIntl } from "react-intl";
import type { FlowDirection, ZoneFlows, Decider } from "@nsgfw/model";
import { useText, type MessageId } from "./messages.js";
import { request, SessionRequestError, isAccessFailure } from "./session.js";

function band(decider: Decider): MessageId {
  if (decider.kind === "rule") return "flowRule";
  if (decider.kind === "layer") return "flowLayer";
  if (decider.kind !== "default") return "flowUnknown";
  switch (decider.element) {
    case "egressAllow":
      return "zoneEgress";
    case "denyAll":
      return "zoneDenyAll";
    case "platformException":
      return "zonePlatform";
    case "intraZoneDefault":
      return "zoneIntra";
    case "inboundFromVirtualNetwork":
    case "outboundToVirtualNetwork":
    case "outboundToInternet":
      return "zoneInherited";
    default:
      return "zoneAzure";
  }
}

export function ZoneFlowsPanel({
  encodedId,
  zoneName,
  vnet,
  onRule,
}: {
  encodedId: string;
  zoneName: string;
  vnet: string;
  onRule: (direction: FlowDirection, name: string) => void;
}) {
  const t = useText(),
    intl = useIntl(),
    client = useQueryClient();
  const [view] = useState(() => crypto.randomUUID());
  const [direction, setDirection] = useState<FlowDirection>("inbound");
  const [days, setDays] = useState("1"),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState("flowAll");
  const data = useQuery({
    queryKey: ["zone-flows", view, encodedId, direction, days],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) =>
      (
        await request(
          "/api/zones/" +
            encodedId +
            "/flows?direction=" +
            direction +
            "&days=" +
            days,
          { signal },
        )
      ).json() as Promise<ZoneFlows>,
  });
  useEffect(() => {
    if (data.error && isAccessFailure(data.error))
      void client.invalidateQueries({ queryKey: ["session"] });
  }, [client, data.error]);
  const outcome = data.data;
  const rows = outcome?.status === "ready" ? outcome.rows : [];
  const filtered = rows.filter(
    (r) =>
      (filter === "flowAll" ||
        filter === (r.allowed ? "flowAllowed" : "flowDenied") ||
        filter === band(r.decider)) &&
      [
        r.source,
        r.destination,
        r.sourceHere || r.destinationHere ? zoneName : "",
        r.port?.toString(),
      ]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const maxCount = Math.max(1, ...rows.map((r) => r.count));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 60000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  function age(date: string) {
    const minutes = Math.max(0, Math.floor((now - Date.parse(date)) / 60000));
    return intl.formatRelativeTime(
      minutes >= 1440
        ? -Math.floor(minutes / 1440)
        : minutes >= 60
          ? -Math.floor(minutes / 60)
          : -minutes,
      minutes >= 1440 ? "day" : minutes >= 60 ? "hour" : "minute",
      { numeric: "auto" },
    );
  }
  return (
    <>
      <div className="flow-filters">
        <div
          className="zone-controls"
          role="group"
          aria-label={t("zoneDirection")}
        >
          {(["inbound", "outbound"] as const).map((d) => (
            <button
              className="basic-button"
              key={d}
              aria-pressed={direction === d}
              onClick={() => {
                setDirection(d);
                if (d === "inbound" && filter === "zoneEgress")
                  setFilter("flowAll");
              }}
            >
              {t(d === "inbound" ? "zoneInbound" : "zoneOutbound")}
            </button>
          ))}
        </div>
        <label>
          {t("flowWindow")}
          <select
            value={days}
            onChange={(e) => {
              setDays(e.target.value);
            }}
          >
            <option value="1">{t("flowDay")}</option>
            <option value="7">{t("flowWeek")}</option>
            <option value="30">{t("flowMonth")}</option>
          </select>
        </label>
      </div>
      {data.isError ? (
        <p role="alert">
          {t(
            data.error instanceof SessionRequestError &&
              data.error.status === 429
              ? "flowBusy"
              : "flowFailed",
          )}{" "}
          <button className="basic-button" onClick={() => void data.refetch()}>
            {t("retry")}
          </button>
        </p>
      ) : !outcome ? (
        <p role="status">{t("loadingRules")}</p>
      ) : outcome.status === "noAccess" ? (
        <p role="status">
          {t("flowAccess")}{" "}
          <button className="basic-button" onClick={() => void data.refetch()}>
            {t("retry")}
          </button>
        </p>
      ) : outcome.status === "unconfigured" ? (
        <p role="status">
          {t("flowNone", { vnet })}{" "}
          <a href="https://learn.microsoft.com/en-us/azure/network-watcher/traffic-analytics">
            {t("flowDocs")}
          </a>
        </p>
      ) : outcome.status === "ready" ? (
        <>
          {outcome.newest && (
            <p>
              {t("flowLatest", { age: age(outcome.newest) })} ·{" "}
              <time dateTime={outcome.newest}>
                {intl.formatDate(outcome.newest, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </time>
            </p>
          )}
          <p>
            {t("flowInterval", { minutes: outcome.intervals.join(", ") })}{" "}
            {t("flowIncomplete")} {outcome.filtered && t("flowFiltered")}
          </p>
          {outcome.truncated && <p>{t("flowLimited")}</p>}
          {rows.length > 0 && (
            <div className="flow-filters">
              <label>
                {t("flowFind")}
                <input
                  type="search"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                  }}
                />
              </label>
              <div
                role="group"
                className="zone-controls flow-filters"
                aria-label={t("flowFilter")}
              >
                {(
                  [
                    "flowAll",
                    "flowAllowed",
                    "flowDenied",
                    "flowRule",
                    "zoneInherited",
                    ...(direction === "outbound"
                      ? ["zoneEgress" as const]
                      : []),
                    "zoneDenyAll",
                    "flowLayer",
                  ] as const
                ).map((k) => (
                  <button
                    key={k}
                    className="basic-button"
                    aria-pressed={filter === k}
                    onClick={() => {
                      setFilter(k);
                    }}
                  >
                    {t(k)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!filtered.length ? (
            <p role="status">
              {t(rows.length ? "flowFilteredEmpty" : "flowEmpty")}
            </p>
          ) : (
            <div className="zone-columns">
              <table>
                <thead>
                  <tr>
                    {(
                      [
                        "source",
                        "destination",
                        "service",
                        "action",
                        "flowCount",
                        "flowLast",
                        "flowDecider",
                      ] as const
                    ).map((k) => (
                      <th scope="col" key={k}>
                        {t(k)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((r, i) => (
                    <tr key={i}>
                      <td>
                        {r.sourceHere ? t("flowHere") + " · " : ""}
                        {r.source || "—"}
                      </td>
                      <td>
                        {r.destinationHere ? t("flowHere") + " · " : ""}
                        {r.destination || "—"}
                      </td>
                      <td>
                        {r.protocol === "T"
                          ? "TCP"
                          : r.protocol === "U"
                            ? "UDP"
                            : r.protocol}{" "}
                        {r.port ?? "—"}
                      </td>
                      <td>{t(r.allowed ? "flowAllowed" : "flowDenied")}</td>
                      <td>
                        {intl.formatNumber(r.count)}{" "}
                        <meter
                          min="0"
                          max={maxCount}
                          value={r.count}
                          aria-hidden="true"
                        />
                      </td>
                      <td>
                        <time dateTime={r.lastSeen}>
                          {intl.formatDate(r.lastSeen, {
                            dateStyle: "short",
                            timeStyle: "short",
                          })}
                        </time>
                      </td>
                      <td>
                        {r.decider.kind === "rule" ? (
                          <button
                            className="basic-button"
                            onClick={() => {
                              onRule(
                                direction,
                                r.decider.kind === "rule"
                                  ? r.decider.emittedName
                                  : r.aclRule,
                              );
                            }}
                          >
                            #{r.decider.number} · {r.decider.name}
                          </button>
                        ) : (
                          <>
                            {t(band(r.decider))}{" "}
                            {r.decider.kind === "default" &&
                              band(r.decider) === "zoneInherited" &&
                              r.decider.element}{" "}
                            {r.layer &&
                              (r.layer === "avnm" ? "AVNM" : "NIC NSG")}{" "}
                            {r.aclRule || "—"}{" "}
                            {r.decider.kind !== "default" && r.aclGroup}{" "}
                            {r.interfaces.join(", ")}
                            {r.decider.kind === "layer" && (
                              <p>{t("flowOutside")}</p>
                            )}
                            {r.ruleKey && (
                              <FlowRuleAction
                                path={"/api/zones/" + encodedId}
                                ruleKey={r.ruleKey}
                                days={days === "1" ? 1 : days === "7" ? 7 : 30}
                                direction={direction}
                              />
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <p role="alert">{t("flowFailed")}</p>
      )}
    </>
  );
}
