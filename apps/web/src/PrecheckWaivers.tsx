import { useCallback, useEffect, useRef, useState } from "react";
import { useText } from "./messages.js";
import { request } from "./session.js";

export interface WaiverNote {
  reason: string;
  grantedBy: string;
  grantedAt: string;
}
export interface PrecheckWaiver extends WaiverNote {
  /** Only who may waive or reads the instance learns the waiver ID. */
  id?: string;
  keys?: string[];
  resourceId: string;
  applies: boolean;
  findings: {
    resourceId: string;
    effect: string;
    assignmentId?: string;
    displayName?: string;
    reason?: string;
  }[];
}
export interface WaivableFinding {
  key?: string;
  /** Names the waiver that covers the deny findings of this assignment on this resource. */
  waiverId?: string;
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

export async function withdrawWaiver(setId: string, id: string) {
  const response = await fetch(
    waiverPath(setId) + "/" + encodeURIComponent(id),
    { method: "DELETE", credentials: "same-origin" },
  );
  return response.status;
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
  withdraw?: (waiver: PrecheckWaiver) => void;
}) {
  const t = useText();
  if (!waivers.length) return null;
  return (
    <ul aria-label={t("precheckWaivers")}>
      {waivers.map((w, i) => (
        <li key={i}>
          {w.findings.map((f, i) => (
            <p key={i}>
              <strong>
                {f.effect} · {f.displayName ?? w.resourceId}
              </strong>
              {f.reason && " · " + f.reason}
            </p>
          ))}
          {!w.applies && <p>{t("waiverNoLongerApplies")}</p>}
          {w.findings.some((f) => f.displayName) && <p>{w.resourceId}</p>}
          {w.findings[0]?.assignmentId && <p>{w.findings[0].assignmentId}</p>}
          <WaivedBy waiver={w} />
          {withdraw && w.id && (
            <button
              type="button"
              className="basic-button"
              onClick={() => {
                withdraw(w);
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

/** Waives the deny findings of one assignment on one resource together. */
export function WaiverDialog({
  setId,
  revision,
  findings,
  close,
  granted,
}: {
  setId: string;
  revision: number;
  findings: WaivableFinding[];
  close: () => void;
  granted: (waiver: PrecheckWaiver) => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState<"waiverFailed" | "waiverAdminRequired">();
  const [finding] = findings;
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  async function grant() {
    setBusy(true);
    setFailed(undefined);
    try {
      const response = await fetch(waiverPath(setId), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          revision,
          keys: [...new Set(findings.map((f) => f.key))],
          reason,
        }),
      });
      if (!response.ok) {
        setFailed(
          response.status === 403 ? "waiverAdminRequired" : "waiverFailed",
        );
        return;
      }
      granted((await response.json()) as PrecheckWaiver);
    } catch {
      setFailed("waiverFailed");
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
        <ul aria-label={t("waiverFindings")}>
          {findings.map((f, i) => (
            <li key={i}>
              <strong>
                {f.effect} · {f.displayName ?? f.resourceId}
              </strong>
              {f.reason && <p>{f.reason}</p>}
            </li>
          ))}
        </ul>
        {finding?.assignmentId && <p>{finding.assignmentId}</p>}
        <dl>
          <dt>{t("waiverResource")}</dt>
          <dd>{finding?.resourceId}</dd>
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
        {failed && <p role="alert">{t(failed)}</p>}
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

interface PolicyResult {
  unverifiedDeletes?: string[];
  blocked: boolean;
  canWaive?: boolean;
  findings: WaivableFinding[];
}
export function PolicyCheck({
  set,
}: {
  set: { setId: string; revision: number };
}) {
  const t = useText();
  const [result, setResult] = useState<PolicyResult | null>(null);
  const [state, setState] = useState<"idle" | "running" | "failed">("idle");
  const [waiving, setWaiving] = useState<WaivableFinding[]>();
  // Grants and withdrawals since the last check, by waiver ID. A grant covers
  // the keys it names; a withdrawal uncovers every finding of the waiver.
  const [changed, setChanged] = useState<
    Record<string, { note: WaiverNote; keys: string[] } | null>
  >({});
  const [withdrawFailed, setWithdrawFailed] = useState<
    "workspaceFailure" | "waiverAdminRequired"
  >();
  const { waivers, refresh } = usePrecheckWaivers(set.setId);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function run() {
    controller.current?.abort();
    const run = new AbortController();
    controller.current = run;
    setResult(null);
    setChanged({});
    setState("running");
    try {
      const response = await request(
        "/api/change-sets/" +
          encodeURIComponent(set.setId) +
          "/previews/" +
          String(set.revision) +
          "/policy-check",
        { method: "POST", signal: run.signal },
      );
      const data = (await response.json()) as PolicyResult;
      if (!run.signal.aborted) {
        setResult(data);
        setState("idle");
      }
    } catch {
      if (!run.signal.aborted) setState("failed");
    }
  }
  const waiverOf = (f: WaivableFinding) => {
    if (f.waiverId === undefined || !(f.waiverId in changed)) return f.waiver;
    const grant = changed[f.waiverId];
    return grant && f.key !== undefined && grant.keys.includes(f.key)
      ? grant.note
      : undefined;
  };
  const order = (f: WaivableFinding) =>
    !blockingFinding(f.effect) ? 2 : waiverOf(f) ? 1 : 0;
  async function withdraw(id: string) {
    setWithdrawFailed(undefined);
    const status = await withdrawWaiver(set.setId, id).catch(() => 0);
    if (status === 403) setWithdrawFailed("waiverAdminRequired");
    else if (status < 200 || status >= 300)
      setWithdrawFailed("workspaceFailure");
    else setChanged((current) => ({ ...current, [id]: null }));
    refresh();
  }
  const findings = [...(result?.findings ?? [])].sort(
    (a, b) => order(a) - order(b),
  );
  const blocked = findings.some(
    (f) => blockingFinding(f.effect) && !waiverOf(f),
  );
  // One Waive button per assignment and resource, on its first deny finding.
  const groups = new Map<string, WaivableFinding[]>();
  for (const f of findings)
    if (f.waiverId && blockingFinding(f.effect))
      groups.set(f.waiverId, [...(groups.get(f.waiverId) ?? []), f]);
  return (
    <section>
      <h3>{t("policyFindings")}</h3>
      <button
        type="button"
        disabled={state === "running"}
        onClick={() => void run()}
      >
        {t("checkPolicies")}
      </button>
      {state === "failed" && <p role="alert">{t("workspaceFailure")}</p>}
      {result && (
        <>
          <p role="status">
            {t(
              blocked
                ? "policyDenied"
                : findings.some((f) => waiverOf(f))
                  ? "policyWaived"
                  : result.findings.length
                    ? "policyInformation"
                    : "noPolicyFindings",
            )}
          </p>
          <ul>
            {result.unverifiedDeletes?.map((id) => (
              <li key={id}>
                {t("policyDeleteUnknown")} · {id}
              </li>
            ))}
            {findings.map((f, i) => {
              const waiver = waiverOf(f);
              return (
                <li key={i}>
                  <strong>
                    {f.effect} · {f.displayName ?? f.resourceId}
                  </strong>
                  {f.assignmentId && <p>{f.assignmentId}</p>}
                  {f.displayName && <p>{f.resourceId}</p>}
                  {f.reason && <p>{f.reason}</p>}
                  {f.ruleId && <p>Rule {f.ruleId}</p>}
                  {waiver ? (
                    <WaivedBy waiver={waiver} />
                  ) : (
                    result.canWaive &&
                    f.key &&
                    f.waiverId &&
                    groups.get(f.waiverId)?.[0] === f && (
                      <button
                        type="button"
                        className="basic-button"
                        onClick={() => {
                          setWaiving(groups.get(f.waiverId ?? ""));
                        }}
                      >
                        {t("waiveDialog")}
                      </button>
                    )
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {waivers.length > 0 && (
        <>
          <h4>{t("precheckWaivers")}</h4>
          <WaiverList
            waivers={waivers}
            {...(result?.canWaive && {
              withdraw: ({ id }: PrecheckWaiver) => {
                if (id) void withdraw(id);
              },
            })}
          />
        </>
      )}
      {withdrawFailed && <p role="alert">{t(withdrawFailed)}</p>}
      {waiving && (
        <WaiverDialog
          setId={set.setId}
          revision={set.revision}
          findings={waiving}
          close={() => {
            setWaiving(undefined);
          }}
          granted={({ id, keys, reason, grantedBy, grantedAt }) => {
            setWaiving(undefined);
            if (id)
              setChanged((current) => ({
                ...current,
                [id]: {
                  note: { reason, grantedBy, grantedAt },
                  keys: keys ?? waiving.flatMap((f) => (f.key ? [f.key] : [])),
                },
              }));
            refresh();
          }}
        />
      )}
    </section>
  );
}
