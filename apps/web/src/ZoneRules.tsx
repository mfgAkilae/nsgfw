import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { EvaluationRow } from "@nsgfw/engine";
import type { Zone, ZoneSecurityLayers } from "@nsgfw/model";
import { useText } from "./messages.js";
import { isAccessFailure, request } from "./session.js";
import { formatPorts } from "./format-ports.js";

import { PolicySettings } from "./PolicySettings.js";
import { ZoneSecurityBand } from "./ZoneSecurityBands.js";

export const zoneRulesPath = /^#\/zones\/([^/]+)\/(rules|settings)$/;
type Direction = "inbound" | "outbound";
interface RuleLabel {
  id: string;
  name: string;
  number: number;
}
interface Detail {
  zone: Zone;
  environment: string;
  version: number;
  exceptions: { gateway: boolean | null; unfilteredEndpoints: boolean | null };
  rules: RuleLabel[];
  directions: Record<Direction, EvaluationRow[]> | null;
  securityLayers?: ZoneSecurityLayers;
}

const order = [
  "zonePlatform",
  "rules",
  "zoneIntra",
  "zoneInherited",
  "zoneEgress",
  "zoneDenyAll",
  "zoneAzure",
] as const;
function band({ origin }: EvaluationRow): (typeof order)[number] {
  if (origin.kind === "rule") return "rules";
  if (origin.kind === "azureDefault") return "zoneAzure";
  switch (origin.element) {
    case "platformException":
      return "zonePlatform";
    case "intraZoneDefault":
      return "zoneIntra";
    case "egressAllow":
      return "zoneEgress";
    case "denyAll":
      return "zoneDenyAll";
    case "inboundFromVirtualNetwork":
    case "outboundToVirtualNetwork":
    case "outboundToInternet":
      return "zoneInherited";
  }
}

function RuleTable({
  rows,
  labels,
}: {
  rows: EvaluationRow[];
  labels?: Map<string, RuleLabel>;
}) {
  const t = useText();
  if (!rows.length) return <p>{t("zoneNoRows")}</p>;
  return (
    <div className="zone-columns">
      <table>
        <thead>
          <tr>
            {labels && <th scope="col">{t("rules")}</th>}
            {(
              [
                "zonePriority",
                "zoneNsgRule",
                "action",
                "source",
                "destination",
                "protocol",
                "zonePorts",
              ] as const
            ).map((key) => (
              <th scope="col" key={key}>
                {t(key)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const rule =
              row.origin.kind === "rule" && labels?.get(row.origin.ruleId);
            return (
              <tr key={row.priority}>
                {labels && (
                  <th scope="row">
                    {rule ? `#${String(rule.number)} · ${rule.name}` : row.name}
                  </th>
                )}
                <td>{row.priority}</td>
                <td>
                  <code>{row.name}</code>
                </td>
                <td>{row.access}</td>
                <td>{row.source.join(", ")}</td>
                <td>{row.destination.join(", ")}</td>
                <td>{row.protocol}</td>
                <td>{formatPorts(row.destinationPorts)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ZoneRules({
  encodedId,
  settings,
  canEdit,
}: {
  encodedId: string;
  settings: boolean;
  canEdit: boolean;
}) {
  const t = useText();
  const client = useQueryClient();
  const [viewKey] = useState(() => crypto.randomUUID());
  const [direction, setDirection] = useState<Direction>("inbound");
  const query = useQuery({
    queryKey: ["zone-rules", encodedId, viewKey],
    gcTime: 0,
    refetchInterval: 30000,
    queryFn: async ({ signal }) =>
      (
        await request("/api/zones/" + encodedId + "/rules", { signal })
      ).json() as Promise<Detail>,
  });
  useEffect(() => {
    if (query.error && isAccessFailure(query.error))
      void client.invalidateQueries({ queryKey: ["session"] });
  }, [query.error, client]);
  if (query.isError)
    return (
      <p role="alert">
        {t("zoneRuleError")}{" "}
        <button className="basic-button" onClick={() => void query.refetch()}>
          {t("retry")}
        </button>
      </p>
    );
  if (!query.data) return <p role="status">{t("loadingRules")}</p>;
  const {
    zone,
    rules,
    directions,
    environment,
    version,
    exceptions,
    securityLayers,
  } = query.data;
  const labels = new Map(rules.map((rule) => [rule.id, rule]));
  return (
    <section className="zone-overview zone-rules" aria-labelledby="zone-title">
      <a href="#/zones">{t("managedZones")}</a>
      <h2 id="zone-title">{zone.name}</h2>
      <p>
        {[
          environment,
          zone.vnetId.split("/").at(-1),
          ...zone.prefixes,
          ...zone.settings.extraPrefixes,
        ].join(" · ")}
      </p>
      <p>
        {t("zoneEgress")} ·{" "}
        {t(
          zone.settings.egressPosture === "strict"
            ? "strictZone"
            : "destinationDecides",
        )}{" "}
        · {t("zoneVersion", { version })}
      </p>
      {exceptions.gateway && <p>{t("zoneGatewayException")}</p>}
      {exceptions.unfilteredEndpoints && <p>{t("unfilteredEndpoints")}</p>}
      {exceptions.gateway === null && <p>{t("zoneGatewayUnknown")}</p>}
      {exceptions.unfilteredEndpoints === null && (
        <p>{t("zoneEndpointsUnknown")}</p>
      )}
      <div
        role="tablist"
        aria-label={t("zoneTabs")}
        className="zone-tabs"
        onKeyDown={(event) => {
          const { key } = event;
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
          event.preventDefault();
          const destination =
            key === "Home"
              ? "rules"
              : key === "End"
                ? "settings"
                : settings
                  ? "rules"
                  : "settings";
          const tab = event.currentTarget.querySelector<HTMLAnchorElement>(
            "#zone-" + destination + "-tab",
          );
          tab?.focus();
          tab?.click();
        }}
      >
        {(["rules", "settings"] as const).map((tab) => (
          <a
            key={tab}
            role="tab"
            href={"#/zones/" + encodedId + "/" + tab}
            id={"zone-" + tab + "-tab"}
            aria-controls={"zone-" + tab + "-panel"}
            tabIndex={tab === (settings ? "settings" : "rules") ? 0 : -1}
            aria-selected={tab === (settings ? "settings" : "rules")}
          >
            {t(tab === "settings" ? "zoneSettingsTab" : "rules")}
          </a>
        ))}
      </div>
      {settings ? (
        <div
          role="tabpanel"
          id="zone-settings-panel"
          aria-labelledby="zone-settings-tab"
        >
          <PolicySettings encodedId={encodedId} canEdit={canEdit} />
        </div>
      ) : (
        <div
          role="tabpanel"
          id="zone-rules-panel"
          aria-labelledby="zone-rules-tab"
        >
          <div
            className="zone-controls"
            role="group"
            aria-label={t("zoneDirection")}
          >
            {(["inbound", "outbound"] as const).map((d) => (
              <button
                className="basic-button"
                key={d}
                aria-pressed={d === direction}
                onClick={() => {
                  setDirection(d);
                }}
              >
                {t(d === "inbound" ? "zoneInbound" : "zoneOutbound")}
              </button>
            ))}
          </div>
          <ZoneSecurityBand
            layers={securityLayers}
            layer="avnm"
            direction={direction}
            referenceTime={query.dataUpdatedAt}
          />
          {direction === "outbound" && (
            <ZoneSecurityBand
              layers={securityLayers}
              layer="nic"
              direction={direction}
              referenceTime={query.dataUpdatedAt}
            />
          )}
          {!directions ? (
            <p role="status">{t("zoneNoTranslation")}</p>
          ) : (
            order
              .filter((key) => key !== "zoneEgress" || direction === "outbound")
              .map((key) => {
                const rows = directions[direction].filter(
                  (row) => band(row) === key,
                );
                return key === "rules" ? (
                  <section key={key}>
                    <h3>{t(key)}</h3>
                    <RuleTable rows={rows} labels={labels} />
                  </section>
                ) : (
                  <details key={key}>
                    <summary>
                      {t(key)} ({rows.length})
                    </summary>
                    <RuleTable rows={rows} />
                  </details>
                );
              })
          )}
          {direction === "inbound" && (
            <ZoneSecurityBand
              layers={securityLayers}
              layer="nic"
              direction={direction}
              referenceTime={query.dataUpdatedAt}
            />
          )}
        </div>
      )}
    </section>
  );
}
