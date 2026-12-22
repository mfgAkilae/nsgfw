import { driftFlowText } from "./drift-flow-preview.js";
import { draftChanged } from "./draft-events.js";
import { historyReviewEvent } from "./HistoryDialog.js";
import { useState } from "react";
import type { DriftReport } from "@nsgfw/model/deployments";
import { useText } from "./messages.js";
import {
  TerraformRoots,
  openTerraformRoots,
  terraformRootKey,
  terraformRootOf,
} from "./TerraformDrift.js";

function resourceKey(resource: DriftReport["resources"][number]) {
  return resource.environmentId + "/" + resource.resourceId;
}

function valueText(value: string) {
  return JSON.stringify(JSON.parse(value), null, 2);
}

const refusals = {
  vnetNsgBusy: "driftOverwriteVnetNsgBusy",
  vnetMemberBusy: "driftOverwriteVnetMemberBusy",
  workerUpgrade: "driftOverwriteWorkerUpgrade",
  asgObjectPair: "driftOverwriteAsgPair",
} as const;

async function overwriteFailure(response: Response) {
  if (response.status === 409) {
    try {
      const { reason } = (await response.json()) as { reason?: unknown };
      if (typeof reason === "string" && reason in refusals)
        return refusals[reason as keyof typeof refusals];
    } catch {
      // A 409 without a reason keeps the general message.
    }
  }
  return "driftOverwriteFailure" as const;
}

export function Drift({
  overwriteOnly = false,
  report,
  failed,
  environment,
}: {
  overwriteOnly?: boolean;
  report: DriftReport | null | undefined;
  failed: boolean | undefined;
  environment: string | null;
}) {
  const t = useText();
  const [selected, select] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<
    | "driftAdoptFailure"
    | "driftOverwriteFailure"
    | "driftOverwriteVnetNsgBusy"
    | "driftOverwriteVnetMemberBusy"
    | "driftOverwriteWorkerUpgrade"
    | "driftOverwriteAsgPair"
    | null
  >(null);
  const [queued, setQueued] = useState("");
  const [terraformDialog, setTerraformDialog] = useState<string | null>(null);
  function confirmationKey(item: DriftReport["resources"][number]) {
    return [resourceKey(item), item.checkedAt, report?.recoverySince].join("|");
  }
  async function overwrite(item: DriftReport["resources"][number]) {
    if (
      !window.confirm(
        t(
          report?.overwriteMode === "recovery"
            ? "driftRecoveryConfirm"
            : "driftOverwriteConfirm",
          { resource: item.resourceId },
        ) +
          "\n" +
          (item.overwrites && item.overwrites.length > 1
            ? t("driftOverwriteMembers") +
              "\n" +
              item.overwrites.join("\n") +
              "\n"
            : "") +
          driftFlowText(item.flowPreview, t) +
          "\n" +
          (item.differences.some((d) =>
            d.field.startsWith("ipv6ApplicationSecurityGroups/"),
          )
            ? t("driftIpv6Leave") + "\n"
            : "") +
          item.differences
            .map((d) => d.field + ": " + d.azure + " → " + d.deployed)
            .join("\n"),
      )
    )
      return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/deployments/drift/overwrite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: item.environmentId,
          resourceId: item.resourceId,
          checkedAt: item.checkedAt,
          recoveryConfirmed: report?.overwriteMode === "recovery",
          recoverySince: report?.recoverySince,
        }),
      });
      if (response.ok) setQueued(confirmationKey(item));
      else setError(await overwriteFailure(response));
    } catch {
      setError("driftOverwriteFailure");
    } finally {
      setPending(false);
    }
  }
  async function adopt(item: DriftReport["resources"][number], field: string) {
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/deployments/drift/adopt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: item.environmentId,
          resourceId: item.resourceId,
          checkedAt: item.checkedAt,
          field,
        }),
      });
      if (!response.ok) {
        setError("driftAdoptFailure");
        return;
      }
      window.dispatchEvent(new Event(draftChanged));
      window.dispatchEvent(new Event(historyReviewEvent));
    } catch {
      setError("driftAdoptFailure");
    } finally {
      setPending(false);
    }
  }
  const filtered = report?.resources.filter(
    (row) => environment === null || row.environmentId === environment,
  );
  const active =
    filtered?.find((row) => resourceKey(row) === selected) ?? filtered?.[0];
  const roots = openTerraformRoots(report, environment);
  const activeRoot = active && terraformRootOf(report, active);
  // Terraform Overwrite goes through the root module, which a Zone reader may not see.
  const terraform = active?.deploymentMode === "Terraform";

  return (
    <section className="dep-panel" aria-label={t("driftTab")}>
      <h2>{t("driftTab")}</h2>
      <p>{t("driftSchedule")}</p>
      {report?.unavailable
        .filter(
          (row) => environment === null || row.environmentId === environment,
        )
        .map((row) => (
          <p key={row.environmentId} role="status">
            {t("driftUnavailable", { environment: row.environmentName })}
          </p>
        ))}
      {failed ? (
        <p role="alert">{t("driftFailure")}</p>
      ) : !filtered ? (
        <p role="status">{t("depLoading")}</p>
      ) : !active ? (
        !roots.length && <p>{t("driftEmpty")}</p>
      ) : (
        <div className="drift-layout">
          <ul className="drift-list">
            {filtered.map((row) => (
              <li key={resourceKey(row)}>
                <button
                  className="basic-button"
                  type="button"
                  aria-pressed={row === active}
                  onClick={() => {
                    select(resourceKey(row));
                    setError(null);
                  }}
                >
                  <strong>{row.resourceId.split("/").at(-1)}</strong>
                  <span>{[row.environmentName, ...row.zones].join(" · ")}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="drift-detail">
            <h3>{active.resourceId.split("/").at(-1)}</h3>
            <p className="drift-id">{active.resourceId}</p>
            <p>
              {t("driftDetected")}{" "}
              <time dateTime={active.detectedAt}>
                {new Date(active.detectedAt).toLocaleString()}
              </time>
              {" · "}
              {t(active.source === "poll" ? "driftPoll" : "driftReconcile")}
              {" · "}
              {t("driftConfirmed")}{" "}
              <time dateTime={active.checkedAt}>
                {new Date(active.checkedAt).toLocaleString()}
              </time>
            </p>
            {activeRoot
              ? activeRoot.canOverwrite && (
                  <button
                    type="button"
                    className="basic-button"
                    onClick={() => {
                      setTerraformDialog(terraformRootKey(activeRoot));
                    }}
                  >
                    {t("driftTerraformRoot", { path: activeRoot.path })}
                  </button>
                )
              : !terraform &&
                active.canResolve &&
                report?.overwriteMode !== "held" && (
                  <button
                    type="button"
                    className="basic-button"
                    disabled={
                      pending ||
                      (report?.overwriteMode === "recovery" &&
                        !report.recoverySince) ||
                      queued === confirmationKey(active)
                    }
                    onClick={() => void overwrite(active)}
                  >
                    {t("driftOverwrite")}
                  </button>
                )}
            {queued === confirmationKey(active) && (
              <p role="status">{t("driftQueued")}</p>
            )}
            {active.deleted && <p role="status">{t("driftNicDeleted")}</p>}
            {active.scaleSet && <p role="status">{t("driftScaleSet")}</p>}
            {active.handover && <p role="status">{t("driftAsgHandover")}</p>}
            {active.asgPair && (
              <p role="status">{t("driftOverwriteAsgPair")}</p>
            )}
            {error && <p role="alert">{t(error)}</p>}
            <div className="version-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t("driftField")}</th>
                    <th scope="col">{t("driftDeployed")}</th>
                    <th scope="col">Azure</th>
                  </tr>
                </thead>
                <tbody>
                  {active.differences.map((change) => (
                    <tr key={change.field}>
                      <th scope="row">{change.field}</th>
                      <td>
                        <pre>{valueText(change.deployed)}</pre>
                      </td>
                      <td>
                        <pre>{valueText(change.azure)}</pre>
                        {!overwriteOnly &&
                          active.canResolve &&
                          change.field.startsWith("securityRules/") && (
                            <button
                              type="button"
                              className="basic-button"
                              disabled={pending}
                              onClick={() => void adopt(active, change.field)}
                            >
                              {t("driftAdopt")}
                            </button>
                          )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
      {!failed && filtered && (
        <TerraformRoots
          roots={roots}
          dialogKey={terraformDialog}
          openDialog={setTerraformDialog}
          onRequested={() => {
            window.dispatchEvent(new Event("deploymentRetry"));
          }}
        />
      )}
    </section>
  );
}
