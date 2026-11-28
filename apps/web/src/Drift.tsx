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
