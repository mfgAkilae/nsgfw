import { useQuery } from "@tanstack/react-query";
import type {
  FlowDirection,
  FlowImpact,
  FlowTightening,
  ZoneSettings,
} from "@nsgfw/model";
import { transportProtocol } from "@nsgfw/model";
import { useText } from "./messages.js";
import { isAccessFailure, request, SessionRequestError } from "./session.js";
import { FlowRuleAction } from "./FlowRuleAction.js";

export function SettingsFlowImpact({
  path,
  token,
  change,
  settings,
  onWrite,
}: {
  path: string;
  token: string;
  change: FlowTightening | FlowDirection;
  settings?: ZoneSettings;
  onWrite: (token: string) => void;
}) {
  const t = useText();
  const direction: FlowDirection =
    change === "inboundFromVirtualNetwork" || change === "inbound"
      ? "inbound"
      : "outbound";
  const encodedSettings = settings
    ? "&impactSettings=" + encodeURIComponent(JSON.stringify(settings))
    : "";
  const query = useQuery({
    queryKey: ["settings-flow-impact", path, token, direction, encodedSettings],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      try {
        return (await (
          await request(
            path +
              "/flows?direction=" +
              direction +
              "&impactToken=" +
              encodeURIComponent(token) +
              encodedSettings,
            { signal },
          )
        ).json()) as FlowImpact;
      } catch (error) {
        if (error instanceof Error && isAccessFailure(error))
          return { status: "noAccess" } as const;
        if (error instanceof SessionRequestError && error.status === 429)
          return { status: "busy" } as const;
        throw error;
      }
    },
  });
  if (query.isPending) return <p role="status">{t("loading")}</p>;
  const data = query.data;
  if (!data || data.status !== "ready")
    return (
      <p role="status">
        {t(
          data?.status === "noAccess"
            ? "flowImpactNoAccess"
            : data?.status === "unconfigured"
              ? "flowImpactUnconfigured"
              : data?.status === "busy"
                ? "flowBusy"
                : "flowFailed",
        )}{" "}
        <button type="button" onClick={() => void query.refetch()}>
          {t("retry")}
        </button>
      </p>
    );
  const impact =
    change === "inbound" || change === "outbound"
      ? data.selected
      : data.changes[change];
  if (!impact) return null;
  return (
    <div>
      <p>
        {settings
          ? t(direction === "inbound" ? "zoneInbound" : "zoneOutbound") + " · "
          : t("flowImpactIfDisabled") + " "}
        {t(
          impact.uncertain && !impact.rows.length
            ? "flowImpactNoConfirmed"
            : "flowImpactCount",
          { count: impact.rows.length },
        )}
      </p>
      {settings && (
        <>
          {impact.allowRules !== undefined && (
            <p>{t("flowImpactRules", { count: impact.allowRules })}</p>
          )}
          {impact.rows.length > 0 && (
            <ul>
              {impact.rows.map((row) => (
                <li key={row.ruleKey ?? JSON.stringify(row)}>
                  {row.source} → {row.destination} ·{" "}
                  {transportProtocol(row.protocol)?.toUpperCase()} {row.port}{" "}
                  {row.ruleKey && (
                    <FlowRuleAction
                      path={path}
                      ruleKey={row.ruleKey}
                      direction={direction}
                      days={30}
                      token={token}
                      settings={settings}
                      onWrite={onWrite}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {(settings || data.filtered || data.truncated) && (
        <p>
          {settings && t("flowIncomplete")} {data.filtered && t("flowFiltered")}{" "}
          {data.truncated && t("flowLimited")}
        </p>
      )}
      {impact.uncertain > 0 && (
        <p>{t("flowImpactUncertain", { count: impact.uncertain })}</p>
      )}
    </div>
  );
}
