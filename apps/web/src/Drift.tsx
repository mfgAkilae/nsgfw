import { draftChanged } from "./draft-events.js";
import { historyReviewEvent } from "./HistoryDialog.js";
import { useState } from "react";
import type { DriftReport } from "@nsgfw/model/deployments";
import { useText } from "./messages.js";

function resourceKey(resource: DriftReport["resources"][number]) {
  return resource.environmentId + "/" + resource.resourceId;
}

function valueText(value: string) {
  return JSON.stringify(JSON.parse(value), null, 2);
}

export function Drift({
  report,
  failed,
  environment,
}: {
  report: DriftReport | null | undefined;
  failed: boolean | undefined;
  environment: string | null;
}) {
  const t = useText();
  const [selected, select] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [queued, setQueued] = useState("");
  async function overwrite(item: DriftReport["resources"][number]) {
    if (
      !window.confirm(
        t("driftOverwriteConfirm", { resource: item.resourceId }) +
          "\n" +
          item.differences
            .map((d) => d.field + ": " + d.azure + " → " + d.deployed)
            .join("\n"),
      )
    )
      return;
    setPending(true);
    setError(false);
    try {
      const response = await fetch("/api/deployments/drift/overwrite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: item.environmentId,
          resourceId: item.resourceId,
          checkedAt: item.checkedAt,
        }),
      });
      if (response.ok) setQueued(resourceKey(item));
      else setError(true);
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }
  async function adopt(item: DriftReport["resources"][number], field: string) {
    setPending(true);
    setError(false);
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
        setError(true);
        return;
      }
      window.dispatchEvent(new Event(draftChanged));
      window.dispatchEvent(new Event(historyReviewEvent));
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }
  const filtered = report?.resources.filter(
    (row) => environment === null || row.environmentId === environment,
  );
  const active =
    filtered?.find((row) => resourceKey(row) === selected) ?? filtered?.[0];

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
        <p>{t("driftEmpty")}</p>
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
            {active.canResolve && (
              <button
                type="button"
                className="basic-button"
                disabled={pending || queued === resourceKey(active)}
                onClick={() => void overwrite(active)}
              >
                {t("driftOverwrite")}
              </button>
            )}
            {queued === resourceKey(active) && (
              <p role="status">{t("driftQueued")}</p>
            )}
            {error && <p role="alert">{t("driftAdoptFailure")}</p>}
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
                        {active.canResolve &&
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
    </section>
  );
}
