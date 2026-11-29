import { Drift } from "./Drift.js";
import { useDeploymentRead } from "./deployment-api.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { draftChanged } from "./draft-events.js";
import { useText } from "./messages.js";
import { request } from "./session.js";
import {
  StepUpDialog,
  type StepUpChallenge,
  type StepUpOutcome,
} from "./StepUpDialog.js";

// Repeat the exact reviewed request after session rotation. The server checks
// its evidence, authority and freshness again under the mutation locks.
export function useEmergencyAction() {
  const [challenge, setChallenge] = useState<StepUpChallenge>();
  const pending = useRef<((outcome: StepUpOutcome) => void) | null>(null);
  const finish = useCallback((outcome: StepUpOutcome) => {
    setChallenge(undefined);
    pending.current?.(outcome);
    pending.current = null;
  }, []);
  useEffect(() => () => pending.current?.("cancelled"), []);
  async function send(url: string, payload: object, description: string) {
    const init = {
      method: "POST",
      headers: { "content-type": "application/json", prefer: "interactive" },
      body: JSON.stringify(payload),
    };
    const result = await fetch(url, init);
    if (result.status !== 428) return result;
    const data = (await result.json()) as { state: string; location: string };
    const outcome = await new Promise<StepUpOutcome>((resolve) => {
      pending.current = resolve;
      setChallenge({ ...data, description });
    });
    return outcome === "done" ? fetch(url, init) : undefined;
  }
  return {
    send,
    dialog: challenge && <StepUpDialog challenge={challenge} finish={finish} />,
  };
}
interface Review {
  version: number;
  baseVersion: number;
  reason: string;
  retranslationCarry?: boolean;
  scopes: string[];
  approvable: string[];
  reviewKey: string;
}
function EmergencyDecision({ entry }: { entry: Review }) {
  const t = useText(),
    action = useEmergencyAction();
  const [comment, setComment] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const [changes, setChanges] = useState<
    {
      kind: string;
      id: string;
      change: string;
      before?: unknown;
      after?: unknown;
    }[]
  >();
  useEffect(() => {
    const run = new AbortController();
    void request(
      "/api/versions/compare?from=" +
        String(entry.baseVersion) +
        "&to=" +
        String(entry.version),
      { signal: run.signal },
    )
      .then(
        (response) =>
          response.json() as Promise<{ changes: NonNullable<typeof changes> }>,
      )
      .then((data) => {
        if (!run.signal.aborted) setChanges(data.changes);
      })
      .catch(() => {
        if (!run.signal.aborted) setError(true);
      });
    return () => {
      run.abort();
    };
  }, [entry.baseVersion, entry.version]);
  async function decide(decision: "approve" | "reject") {
    setBusy(true);
    setError(false);
    try {
      const response = await action.send(
        "/api/versions/" + String(entry.version) + "/emergency-review",
        { decision, reviewKey: entry.reviewKey, comment },
        t("approveAfterwards"),
      );
      if (response && !response.ok) setError(true);
      if (response?.ok) window.dispatchEvent(new Event(draftChanged));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article>
      {action.dialog}
      <h3>
        {t(entry.retranslationCarry ? "retranslation" : "emergencyCommit")} · V
        {entry.version}
      </h3>
      <p>{entry.reason}</p>
      {changes && (
        <details>
          <summary>
            {t("reviewDraft")} · V{entry.baseVersion} → V{entry.version}
          </summary>
          {changes.map((c) => (
            <details key={c.kind + ":" + c.id}>
              <summary>
                {c.change} · {c.kind} · {c.id}
              </summary>
              <pre>
                {JSON.stringify({ before: c.before, after: c.after }, null, 2)}
              </pre>
            </details>
          ))}
        </details>
      )}
      <ul>
        {entry.scopes.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ul>
      {entry.approvable.length > 0 && (
        <button
          disabled={busy || !changes}
          onClick={() => void decide("approve")}
        >
          {t("approveAfterwards")}
        </button>
      )}
      {!entry.retranslationCarry && (
        <>
          <label>
            {t("reviewComment")}
            <input
              value={comment}
              maxLength={2000}
              onChange={(e) => {
                setComment(e.target.value);
              }}
            />
          </label>
          <button
            disabled={busy || !changes || !comment.trim()}
            onClick={() => void decide("reject")}
          >
            {t("rejectReview")}
          </button>
        </>
      )}
      {error && <p role="alert">{t("workspaceFailure")}</p>}
    </article>
  );
}
export function EmergencyReviews() {
  const t = useText();
  const [entries, setEntries] = useState<Review[]>([]);
  useEffect(() => {
    let active: AbortController | undefined;
    function load() {
      active?.abort();
      const run = new AbortController();
      active = run;
      void request("/api/versions/emergency-reviews", { signal: run.signal })
        .then((r) => r.json() as Promise<Review[]>)
        .then((rows) => {
          if (!run.signal.aborted) setEntries(rows);
        })
        .catch(() => {
          if (!run.signal.aborted) setEntries([]);
        });
    }
    load();
    const timer = setInterval(load, 5000);
    window.addEventListener(draftChanged, load);
    return () => {
      active?.abort();
      clearInterval(timer);
      window.removeEventListener(draftChanged, load);
    };
  }, []);
  return (
    entries.length > 0 && (
      <section>
        <h2>{t("approveAfterwards")}</h2>
        {entries.map((e) => (
          <EmergencyDecision key={e.reviewKey} entry={e} />
        ))}
      </section>
    )
  );
}
export interface EmergencyPolicy {
  resourceIds: string[];
  reviewKey: string;
  blockingKeys: string[];
  unverifiedDeletes?: string[];
  findings: {
    resourceId: string;
    key: string;
    effect: string;
    assignmentId?: string;
    ruleId?: string | null;
    displayName?: string;
    reason?: string;
  }[];
}

export function EmergencyDrift({ resourceIds }: { resourceIds: string[] }) {
  const report = useDeploymentRead("/api/deployments/drift")?.data;
  if (!report || report.overwriteMode !== "normal") return null;
  const ids = new Set(resourceIds.map((id) => id.toLowerCase()));
  const resources = report.resources.filter((r) =>
    ids.has(r.resourceId.toLowerCase()),
  );
  return resources.length ? (
    <Drift
      report={{ ...report, resources, unavailable: [] }}
      environment={null}
      failed={false}
      overwriteOnly
    />
  ) : null;
}
