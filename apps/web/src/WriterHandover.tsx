import { useEffect, useState } from "react";
import type { HandoverEvidence, HandoverReview } from "@nsgfw/model";
import { draftChanged } from "./draft-events.js";
import { useText } from "./messages.js";

export function useWriterHandover(setId: string, revision: number) {
  const [result, setResult] = useState<{
    setId: string;
    revision: number;
    review?: HandoverReview;
    failed: boolean;
  }>();
  const [reload, setReload] = useState(0);
  function refresh() {
    setReload((value) => value + 1);
  }
  useEffect(() => {
    let active: AbortController | undefined;
    const load = () => {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      void fetch(
        `/api/change-sets/${encodeURIComponent(setId)}/previews/${String(revision)}/handover`,
        {
          signal: controller.signal,
        },
      )
        .then(async (response) => {
          if (!response.ok && response.status !== 404)
            throw new Error("Handover unavailable");
          const review = response.ok
            ? ((await response.json()) as HandoverReview)
            : undefined;
          if (!controller.signal.aborted)
            setResult({
              setId,
              revision,
              failed: false,
              ...(review && { review }),
            });
        })
        .catch(() => {
          if (!controller.signal.aborted)
            setResult({ setId, revision, failed: true });
        });
    };
    load();
    window.addEventListener(draftChanged, load);
    return () => {
      active?.abort();
      window.removeEventListener(draftChanged, load);
    };
  }, [setId, revision, reload]);
  const current =
    result?.setId === setId && result.revision === revision
      ? result
      : undefined;
  return {
    review: current?.review,
    loading: !current,
    failed: current?.failed,
    refresh,
  };
}

const sources = {
  markers: "writerMarkers",
  resourceChanges: "writerGraph",
  activityLog: "writerActivity",
  repository: "writerRepository",
} as const;

const checks = {
  terraformResource: "writerTerraformResource",
  terraformSubnet: "writerTerraformSubnet",
  armSubnet: "writerArmSubnet",
  otherInstance: "writerOtherInstance",
  otherWriter: "writerOther",
  unknown: "writerUnknown",
} as const;

export function writerCheckIds(evidence: HandoverEvidence[]) {
  return evidence.flatMap((entry) =>
    entry.checks.map((check) => entry.zoneId + ":" + check),
  );
}

export function WriterHandover({
  review,
  checked,
  toggle,
}: {
  review: HandoverReview;
  checked?: ReadonlySet<string>;
  toggle?: (id: string) => void;
}) {
  const t = useText();
  const confirmation = review.confirmation;
  const evidence = toggle
    ? review.evidence
    : (confirmation?.evidence ?? review.evidence);
  if (!evidence.length) return null;
  return (
    <section>
      <h3>{t("writerHandover")}</h3>
      {review.stale && <p role="alert">{t("writerHandoverChanged")}</p>}
      {confirmation && (
        <p>
          {t("writerConfirmed", { actor: confirmation.actor })} ·{" "}
          <time dateTime={confirmation.at}>
            {new Date(confirmation.at).toLocaleString()}
          </time>
        </p>
      )}
      {evidence.map((entry) => (
        <fieldset key={entry.zoneId}>
          <legend>
            {t(entry.disposition === "adopt" ? "writerAdopt" : "writerSwap")} ·{" "}
            {entry.nsgId ?? entry.subnetId}
          </legend>
          {entry.nsgId && <p>{entry.subnetId}</p>}
          {entry.sources.map((source) => (
            <details
              key={source.source}
              open={source.findings.length > 0 || source.status === "unknown"}
            >
              <summary>
                {t(sources[source.source])} ·{" "}
                {t(
                  source.status === "unknown"
                    ? "writerSourceUnknown"
                    : source.findings.length
                      ? "writerFound"
                      : "writerNoFindings",
                )}
              </summary>
              <ul>
                {source.findings.map((f, index) => (
                  <li key={index}>
                    {f.resourceId} · {f.value || t("writerSourceUnknown")}
                    {[f.operation, f.client, f.at, f.recordId]
                      .flatMap((part) => (part ? [" · " + part] : []))
                      .join("")}
                  </li>
                ))}
              </ul>
            </details>
          ))}
          {entry.checks.map((check) => {
            const id = entry.zoneId + ":" + check;
            return toggle ? (
              <label key={id} style={{ display: "block" }}>
                <input
                  type="checkbox"
                  checked={checked?.has(id) ?? false}
                  onChange={() => {
                    toggle(id);
                  }}
                />
                {t(checks[check])}
              </label>
            ) : (
              <p key={id}>{t(checks[check])}</p>
            );
          })}
        </fieldset>
      ))}
    </section>
  );
}
