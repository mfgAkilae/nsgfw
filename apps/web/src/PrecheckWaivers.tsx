import { useCallback, useEffect, useRef, useState } from "react";
import { useText } from "./messages.js";
import { request } from "./session.js";

export interface WaiverNote {
  reason: string;
  grantedBy: string;
  grantedAt: string;
}
export interface PrecheckWaiver extends WaiverNote {
  key: string;
  resourceId: string;
  finding: {
    resourceId: string;
    effect: string;
    assignmentId?: string;
    displayName?: string;
    reason?: string;
  };
}
export interface WaivableFinding {
  key?: string;
  resourceId: string;
  effect: string;
  assignmentId?: string;
  displayName?: string;
  reason?: string;
  ruleId?: string | null;
  waiver?: WaiverNote;
}

export function blockingFinding(effect: string) {
  return ["deny", "denyaction"].includes(effect.toLowerCase());
}

const waiverPath = (setId: string) =>
  "/api/change-sets/" + encodeURIComponent(setId) + "/precheck-waivers";

export function usePrecheckWaivers(setId: string) {
  const [waivers, setWaivers] = useState<PrecheckWaiver[]>([]);
  const [generation, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void request(waiverPath(setId), { signal: controller.signal })
      .then((r) => r.json() as Promise<PrecheckWaiver[]>)
      .then((rows) => {
        if (!controller.signal.aborted) setWaivers(rows);
      })
      .catch(() => {
        if (!controller.signal.aborted) setWaivers([]);
      });
    return () => {
      controller.abort();
    };
  }, [setId, generation]);
  return {
    waivers,
    refresh: useCallback(() => {
      refresh((n) => n + 1);
    }, []),
  };
}

export async function withdrawWaiver(setId: string, key: string) {
  const response = await fetch(
    waiverPath(setId) + "/" + encodeURIComponent(key),
    { method: "DELETE", credentials: "same-origin" },
  );
  return response.ok;
}

export function WaivedBy({ waiver }: { waiver: WaiverNote }) {
  const t = useText();
  return (
    <p>
      {t("waivedBy", { name: waiver.grantedBy, reason: waiver.reason })} ·{" "}
      <time dateTime={waiver.grantedAt}>
        {new Date(waiver.grantedAt).toLocaleString()}
      </time>
    </p>
  );
}

export function WaiverList({
  waivers,
  withdraw,
}: {
  waivers: PrecheckWaiver[];
  withdraw?: (key: string) => void;
}) {
  const t = useText();
  if (!waivers.length) return null;
  return (
    <ul aria-label={t("precheckWaivers")}>
      {waivers.map((w) => (
        <li key={w.key}>
          <strong>
            {w.finding.effect} · {w.finding.displayName ?? w.resourceId}
          </strong>
          {w.finding.displayName && <p>{w.resourceId}</p>}
          {w.finding.assignmentId && <p>{w.finding.assignmentId}</p>}
          <WaivedBy waiver={w} />
          {withdraw && (
            <button
              type="button"
              className="basic-button"
              onClick={() => {
                withdraw(w.key);
              }}
            >
              {t("withdrawWaiver")}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function WaiverDialog({
  setId,
  revision,
  finding,
  close,
  granted,
}: {
  setId: string;
  revision: number;
  finding: WaivableFinding;
  close: () => void;
  granted: (waiver: PrecheckWaiver) => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  async function grant() {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch(waiverPath(setId), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision, key: finding.key, reason }),
      });
      if (!response.ok) {
        setFailed(true);
        return;
      }
      granted((await response.json()) as PrecheckWaiver);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="precheck-waiver-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && reason.trim()) void grant();
        }}
      >
        <h2 id="precheck-waiver-title">{t("waiverDialogTitle")}</h2>
        <p>
          <strong>
            {finding.effect} · {finding.displayName ?? finding.resourceId}
          </strong>
        </p>
        {finding.assignmentId && <p>{finding.assignmentId}</p>}
        {finding.reason && <p>{finding.reason}</p>}
        <dl>
          <dt>{t("waiverResource")}</dt>
          <dd>{finding.resourceId}</dd>
          <dt>{t("waiverChangeSet")}</dt>
          <dd>{setId}</dd>
        </dl>
        <p>{t("waiverExplanation")}</p>
        <label>
          {t("waiverReason")}
          <textarea
            required
            maxLength={2000}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
            }}
          />
        </label>
        {failed && <p role="alert">{t("waiverFailed")}</p>}
        <button
          type="submit"
          className="primary-button"
          disabled={busy || !reason.trim()}
        >
          {t("grantWaiver")}
        </button>
        <button
          type="button"
          className="basic-button"
          disabled={busy}
          onClick={close}
        >
          {t("cancelWaiver")}
        </button>
      </form>
    </dialog>
  );
}
