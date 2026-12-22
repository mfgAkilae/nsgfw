import { ZoneFlowsPanel } from "./ZoneFlows.js";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { EvaluationRow } from "@nsgfw/engine";
import type { Zone, ZoneSecurityLayers } from "@nsgfw/model";
import { useText } from "./messages.js";
import { isAccessFailure, request, shownData } from "./session.js";
import { formatPorts } from "./format-ports.js";

import { PolicySettings } from "./PolicySettings.js";
import { ZoneSecurityBand } from "./ZoneSecurityBands.js";

export const zoneRulesPath = /^#\/zones\/([^/]+)\/(rules|settings|flows)$/;
const zoneTabs = [
  { id: "rules", label: "rules" },
  { id: "settings", label: "zoneSettingsTab" },
  { id: "flows", label: "flows" },
] as const;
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
              <tr key={row.priority} tabIndex={-1} data-nsg-rule={row.name}>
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
  activeTab,
  canEdit,
}: {
  encodedId: string;
  activeTab: (typeof zoneTabs)[number]["id"];
  canEdit: boolean;
}) {
  const t = useText();
  const client = useQueryClient();
  const [viewKey] = useState(() => crypto.randomUUID());
  const [direction, setDirection] = useState<Direction>("inbound");
  const [focusRule, setFocusRule] = useState<string | null>(null);
  useEffect(() => {
    if (activeTab === "rules" && focusRule) {
      document
        .querySelector<HTMLElement>(
          '[data-nsg-rule="' + CSS.escape(focusRule) + '"]',
        )
        ?.focus();
      setFocusRule(null);
    }
  }, [activeTab, focusRule]);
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
  const shown = shownData(query);
  const failure = query.isError && (
    <p role="alert">
      {t("zoneRuleError")}{" "}
      <button className="basic-button" onClick={() => void query.refetch()}>
        {t("retry")}
      </button>
    </p>
  );
  if (!shown) return failure || <p role="status">{t("loadingRules")}</p>;
  const {
    zone,
    rules,
    directions,
    environment,
    version,
    exceptions,
    securityLayers,
  } = shown;
  const labels = new Map(rules.map((rule) => [rule.id, rule]));
  return (
    <section className="zone-overview zone-rules" aria-labelledby="zone-title">
      {failure}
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
          const current = zoneTabs.findIndex(({ id }) => id === activeTab);
          const count = zoneTabs.length;
          const destination =
            key === "Home"
              ? 0
              : key === "End"
                ? count - 1
                : (current + (key === "ArrowLeft" ? -1 : 1) + count) % count;
          const tab = event.currentTarget
            .querySelectorAll<HTMLAnchorElement>('a[role="tab"]')
            .item(destination);
          tab.focus();
          tab.click();
        }}
      >
        {zoneTabs.map(({ id, label }) => (
          <a
            key={id}
            role="tab"
            href={"#/zones/" + encodedId + "/" + id}
            id={"zone-" + id + "-tab"}
            aria-controls={"zone-" + id + "-panel"}
            tabIndex={id === activeTab ? 0 : -1}
            aria-selected={id === activeTab}
          >
            {t(label)}
          </a>
        ))}
      </div>
      {activeTab === "settings" ? (
        <div
          role="tabpanel"
          id="zone-settings-panel"
          aria-labelledby="zone-settings-tab"
        >
          <PolicySettings encodedId={encodedId} canEdit={canEdit} />
        </div>
      ) : activeTab === "flows" ? (
        <div
          role="tabpanel"
          id="zone-flows-panel"
          aria-labelledby="zone-flows-tab"
        >
          <ZoneFlowsPanel
            encodedId={encodedId}
            zoneName={zone.name}
            vnet={zone.vnetId}
            onRule={(next, name) => {
              setDirection(next);
              window.location.hash = "/zones/" + encodedId + "/rules";
              setFocusRule(name);
            }}
          />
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
