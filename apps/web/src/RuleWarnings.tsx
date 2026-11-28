import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { Rule } from "@nsgfw/model";
import type { RuleWarning, SecurityLayerWarning } from "@nsgfw/engine";
import type { RuleWorkspace } from "./rule-api.js";
import { useText } from "./Console.js";
import { request } from "./session.js";

interface EditorWarnings {
  cost: { managedNsgCount: number; nsgRuleCount: number } | null;
  warnings: (
    Exclude<RuleWarning, { code: "unusedObject" }> | SecurityLayerWarning
  )[];
}

export function RuleWarnings({
  rule,
  data,
  children,
}: {
  rule: Rule;
  data: RuleWorkspace;
  children?: ReactNode;
}) {
  const t = useText();
  const saved = data.rules.find((r) => r.id === rule.id);
  const current =
    saved &&
    saved.action === rule.action &&
    saved.enabled === rule.enabled &&
    (["source", "destination", "service"] as const).every(
      (key) =>
        saved[key].length === rule[key].length &&
        saved[key].every((id, i) => id === rule[key][i]),
    );
  const result = useQuery({
    queryKey: ["rule-warnings", data.authorId, rule.id, data.token],
    enabled: Boolean(current),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const url =
        "/api/rules/" +
        encodeURIComponent(rule.id) +
        "/warnings?" +
        new URLSearchParams({ token: data.token }).toString();
      return (await request(url, { signal })).json() as Promise<EditorWarnings>;
    },
  });
  const value = result.data;
  return (
    <section
      className="rule-warnings"
      aria-labelledby="rule-warnings-heading"
      aria-live="polite"
    >
      <h3 id="rule-warnings-heading">{t("beforeSubmit")}</h3>
      {!current ? (
        <p>{t("warningsAfterSave")}</p>
      ) : result.isError || !value ? (
        <p>
          {t(
            result.isError ? "ruleWarningsUnavailable" : "loadingRuleWarnings",
          )}
          {result.isError && (
            <button
              type="button"
              className="basic-button"
              onClick={() => void result.refetch()}
            >
              {t("retry")}
            </button>
          )}
        </p>
      ) : (
        <>
          <p>{value.cost ? t("ruleCost", value.cost) : t("ruleCostScoped")}</p>
          {value.warnings.length > 0 ? (
            <ul>
              {value.warnings.map((w) => {
                if (w.severity !== "warning") {
                  const {
                    layer,
                    layerRuleId,
                    nicGroupId,
                    zoneName,
                    direction,
                  } = w.params;
                  const message =
                    layer === "nic"
                      ? "blockedByNic"
                      : w.code === "blockedBySecurityLayer"
                        ? "blockedByAvnm"
                        : "bypassedByAvnm";
                  return (
                    <li
                      key={JSON.stringify([
                        layerRuleId,
                        nicGroupId,
                        zoneName,
                        direction,
                      ])}
                    >
                      <strong className={`layer-severity-${w.severity}`}>
                        {t(
                          w.severity === "high"
                            ? "layerWarningHigh"
                            : "layerWarningMedium",
                        )}
                      </strong>{" "}
                      {t(message, {
                        ...w.params,
                        direction: t(
                          direction === "inbound"
                            ? "layerWarningInbound"
                            : "layerWarningOutbound",
                        ),
                        group: nicGroupId?.split("/").at(-1) ?? "",
                      })}
                    </li>
                  );
                }
                return (
                  <li key={w.code}>
                    {w.code === "internetManagementPort"
                      ? t(w.code, {
                          ports: w.params.managementPorts
                            .map(
                              (p) =>
                                p.protocol.toUpperCase() + " " + String(p.port),
                            )
                            .join(", "),
                        })
                      : w.code === "manyManagedNsgs"
                        ? t(w.code, w.params)
                        : t(w.code)}
                  </li>
                );
              })}
            </ul>
          ) : (
            value.cost && <p>{t("noRuleWarnings")}</p>
          )}
        </>
      )}
      {children}
    </section>
  );
}
