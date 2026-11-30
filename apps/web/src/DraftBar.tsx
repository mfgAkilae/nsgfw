import {
  ApprovalComparison,
  type ApprovalChange,
} from "./ApprovalComparison.js";
import { ReviewDecision } from "./ReviewDecision.js";
import { PathImpact } from "./ToolPaths.js";
import { DraftSwitcher, type DraftManagement } from "./ChangeSets.js";
import { useEffect, useRef, useState } from "react";
import type { DraftPreview, PreviewSummary, PolicyRow } from "@nsgfw/engine";
import { ImportNote } from "./ImportNote.js";
import { draftChanged } from "./draft-events.js";
import { discardChangeSet } from "./rule-api.js";
import { request } from "./session.js";
import { useText } from "./messages.js";
import "./preview.css";
import { CommitDialog } from "./Versions.js";
import {
  blockingFinding,
  usePrecheckWaivers,
  WaivedBy,
  WaiverDialog,
  WaiverList,
  withdrawWaiver,
  type WaivableFinding,
  type WaiverNote,
} from "./PrecheckWaivers.js";
import { Conflicts } from "./Conflicts.js";
import { formatPorts } from "./format-ports.js";

import { historyReviewEvent, type HistoryTarget } from "./HistoryDialog.js";

interface Summary {
  schedule?: { id: string; at: string; afterRetranslation?: boolean };
  folderEditsSinceApproval?: {
    revision: number;
    name: string;
    verb: "create" | "edit" | "move" | "delete";
  }[];
  scoped?: boolean;
  rejection?: string;
  reviewKey?: string;
  restrictedConflicts?: boolean;
  missingEditorScopes?: string[];
  history?: HistoryTarget;
  editCount: number | null;
  owned: boolean;
  description: string;
  ticket: string;
  conflicts: number;
  setId: string;
  revision: number;
  token: string;
  summary: PreviewSummary | null;
}
const labels = {
  added: "previewAdded",
  removed: "previewRemoved",
  changed: "previewChanged",
  renumbered: "previewRenumbered",
  create: "previewAdded",
  delete: "previewRemoved",
  edit: "previewChanged",
  move: "previewMoved",
} as const;
function Blocker({
  summary,
}: {
  summary: Pick<PreviewSummary, "reason" | "limits">;
}) {
  const t = useText();
  return (
    <div role="alert">
      <strong>{t("previewBlocked")}</strong>{" "}
      {summary.reason === "validation"
        ? summary.limits.map((f, i) => (
            <span key={i}>
              {f.code === "limit"
                ? t("previewLimit", {
                    id: f.managedNsgId,
                    limit: f.limit,
                    count: String(f.count),
                    max: String(f.maximum),
                  })
                : f.code === "missingPrivateEndpointInventory"
                  ? t("previewMissingPe", { id: f.managedNsgId })
                  : t("previewName", { id: f.managedNsgId, name: f.name })}{" "}
            </span>
          ))
        : t(
            summary.reason === "importSourceChanged"
              ? "importSourceChanged"
              : summary.reason === "importBaselineChanged"
                ? "importBaselineChanged"
                : summary.reason === "importNotes"
                  ? "openImport"
                  : summary.reason === "notOrderable"
                    ? "previewCycle"
                    : summary.reason === "missingDeployedState"
                      ? "previewMissing"
                      : summary.reason === "handoverRequired"
                        ? "historyHandover"
                        : "previewInvalid",
          )}
    </div>
  );
}
function ruleLine(rule: PolicyRow) {
  return [
    rule.priority,
    rule.access,
    rule.source.join(", ") + " → " + rule.destination.join(", "),
    rule.protocol,
    formatPorts(rule.destinationPorts),
  ].join(" · ");
}
interface PolicyResult {
  unverifiedDeletes?: string[];
  blocked: boolean;
  canWaive?: boolean;
  findings: WaivableFinding[];
}
function PolicyCheck({ set }: { set: Pick<Summary, "setId" | "revision"> }) {
  const t = useText();
  const [result, setResult] = useState<PolicyResult | null>(null);
  const [state, setState] = useState<"idle" | "running" | "failed">("idle");
  const [waiving, setWaiving] = useState<WaivableFinding>();
  // Grants and withdrawals since the last check, by finding key.
  const [changed, setChanged] = useState<Record<string, WaiverNote | null>>({});
  const [withdrawFailed, setWithdrawFailed] = useState(false);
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
  const waiverOf = (f: WaivableFinding) =>
    f.key !== undefined && f.key in changed ? changed[f.key] : f.waiver;
  const order = (f: WaivableFinding) =>
    !blockingFinding(f.effect) ? 2 : waiverOf(f) ? 1 : 0;
  async function withdraw(key: string) {
    setWithdrawFailed(false);
    const ok = await withdrawWaiver(set.setId, key).catch(() => false);
    if (!ok) setWithdrawFailed(true);
    else setChanged((current) => ({ ...current, [key]: null }));
    refresh();
  }
  const findings = [...(result?.findings ?? [])].sort(
    (a, b) => order(a) - order(b),
  );
  const blocked = findings.some(
    (f) => blockingFinding(f.effect) && !waiverOf(f),
  );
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
                <li key={f.key ?? i}>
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
                    blockingFinding(f.effect) && (
                      <button
                        type="button"
                        className="basic-button"
                        onClick={() => {
                          setWaiving(f);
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
            {...((!result || result.canWaive) && {
              withdraw: (key: string) => void withdraw(key),
            })}
          />
        </>
      )}
      {withdrawFailed && <p role="alert">{t("workspaceFailure")}</p>}
      {waiving && (
        <WaiverDialog
          setId={set.setId}
          revision={set.revision}
          finding={waiving}
          close={() => {
            setWaiving(undefined);
          }}
          granted={({ key, reason, grantedBy, grantedAt }) => {
            setWaiving(undefined);
            setChanged((current) => ({
              ...current,
              [key]: { reason, grantedBy, grantedAt },
            }));
            refresh();
          }}
        />
      )}
    </section>
  );
}
export function Review({
  set,
  close,
}: {
  set: Pick<Summary, "setId" | "revision" | "owned"> & Partial<Summary>;
  close: () => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null);
  const [readRevision, refreshRead] = useState(0);
  useEffect(() => {
    const reload = () => {
      refreshRead((n) => n + 1);
    };
    window.addEventListener(draftChanged, reload);
    return () => {
      window.removeEventListener(draftChanged, reload);
    };
  }, []);
  const [approvalKey, setApprovalKey] = useState<string>();
  const [openAdoptZones, setOpenAdoptZones] = useState<
    { id: string; name: string }[]
  >([]);
  const [approvalChanges, setApprovalChanges] = useState<ApprovalChange[]>([]);
  const [artifact, setArtifact] = useState<DraftPreview | null>(null),
    [error, setError] = useState(false);
  async function importAction(endpoint: string, payload: object) {
    try {
      const response = await request("/api/zones/onboarding/" + endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, token: set.token }),
      });
      if (!response.ok) setError(true);
      window.dispatchEvent(new Event(draftChanged));
    } catch {
      setError(true);
    }
  }
  const writes = new Map(
    artifact?.status === "ready"
      ? artifact.plan.writes.map((w) => [w.id, w])
      : [],
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    // A scoped detail can finish before its summary. The first reviewKey mounts
    // a new dialog, so wait for that key before exposing actionable evidence.
    if (set.scoped && !set.reviewKey) return;
    const controller = new AbortController();
    void request(
      "/api/change-sets/" +
        encodeURIComponent(set.setId) +
        "/previews/" +
        String(set.revision),
      { signal: controller.signal },
    )
      .then(
        (r) =>
          r.json() as Promise<{
            artifact: DraftPreview | null;
            approvalKey?: string;
            openAdoptZones?: { id: string; name: string }[];
            approvalChanges?: ApprovalChange[];
          }>,
      )
      .then((r) => {
        if (!controller.signal.aborted) {
          setOpenAdoptZones(r.openAdoptZones ?? []);
          setArtifact(r.artifact);
          setApprovalKey(r.approvalKey);
          setApprovalChanges(r.approvalChanges ?? []);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [
    set.setId,
    set.revision,
    set.scoped,
    set.reviewKey,
    Boolean(set.summary),
    readRevision,
  ]);
  return (
    <dialog
      ref={dialog}
      className="preview-review"
      aria-labelledby="preview-heading"
      onCancel={close}
    >
      <header>
        <h2 id="preview-heading">{t("reviewDraft")}</h2>
        <button className="basic-button" onClick={close}>
          {t("closeReview")}
        </button>
      </header>
      {artifact?.status === "ready" && (
        <ReviewDecision
          approvalKey={approvalKey}
          id={set.setId}
          revision={set.revision}
          owned={set.owned}
          description={set.description ?? ""}
          ticket={set.ticket ?? ""}
          closing={artifact.toolPaths?.hold === "closingToolPath"}
        />
      )}
      <ApprovalComparison changes={approvalChanges} />
      {set.rejection && (
        <p role="status">
          {t("reviewComment")} · {set.rejection}
        </p>
      )}
      {set.history && (
        <p>
          {t(
            set.history.action === "restore"
              ? "historyRestore"
              : "historyRevert",
            { version: set.history.version },
          )}
        </p>
      )}
      {artifact?.status === "blocked" ? (
        <Blocker
          summary={{
            reason: artifact.reason,
            limits:
              artifact.reason === "validation"
                ? artifact.findings.filter((f) => f.severity === "error")
                : [],
          }}
        />
      ) : (
        set.summary?.status === "blocked" && <Blocker summary={set.summary} />
      )}
      {set.scoped && <p>{t("previewScopes")}</p>}
      {error ? (
        <p role="alert">{t("workspaceFailure")}</p>
      ) : !artifact ? (
        <p role="status">{t("computingPreview")}</p>
      ) : (
        <>
          {"imports" in artifact &&
            artifact.imports.map((entry) => (
              <section key={entry.zoneId}>
                <h3>
                  {t("importSnapshot")} · {entry.snapshot.name}
                </h3>
                <p>
                  {t(entry.disposition === "adopt" ? "adoptNsg" : "swapNsg")}
                </p>
                {entry.sourceReview && (
                  <div>
                    <p>
                      {t(
                        entry.sourceReview.action === "pending"
                          ? "importSourceChanged"
                          : entry.sourceReview.action === "keep"
                            ? "keepSnapshot"
                            : "reimportSnapshot",
                      )}{" "}
                      · {t("reviewedBy", { author: entry.sourceReview.author })}{" "}
                      ·{" "}
                      <time dateTime={entry.sourceReview.at}>
                        {entry.sourceReview.at}
                      </time>
                    </p>
                    <details>
                      <summary>{t("previousSnapshot")}</summary>
                      <pre>
                        {JSON.stringify(entry.sourceReview.previous, null, 2)}
                      </pre>
                    </details>
                    <details>
                      <summary>{t("currentSnapshot")}</summary>
                      <pre>
                        {JSON.stringify(entry.sourceReview.current, null, 2)}
                      </pre>
                    </details>
                    {entry.sourceReview.edits.length > 0 && (
                      <details>
                        <summary>{t("affectedImportEdits")}</summary>
                        <pre>
                          {JSON.stringify(entry.sourceReview.edits, null, 2)}
                        </pre>
                      </details>
                    )}
                    {set.token &&
                      entry.canResolve !== false &&
                      entry.sourceReview.action === "pending" &&
                      (["reimport", "keep"] as const).map((choice) => (
                        <button
                          key={choice}
                          className="basic-button"
                          onClick={() =>
                            void importAction("source-decision", {
                              choice,
                              zoneId: entry.zoneId,
                            })
                          }
                        >
                          {t(
                            choice === "keep"
                              ? "keepSnapshot"
                              : "reimportSnapshot",
                          )}
                        </button>
                      ))}
                  </div>
                )}
                {entry.changes === null ? (
                  <p>{t("trafficUnknown")}</p>
                ) : !entry.changes.length ? (
                  <p>{t("trafficUnchanged")}</p>
                ) : (
                  <details open>
                    <summary>{t("trafficChanges")}</summary>
                    <ul>
                      {entry.changes.map((c, i) => (
                        <li key={i}>
                          {c.direction} · {c.access} · {c.witness.protocol} ·{" "}
                          {c.witness.source} ({c.witness.sourcePort}) →{" "}
                          {c.witness.destination} ({c.witness.destinationPort})
                          · {c.before} → {c.after}
                          {c.witness.insideTags.map(({ address, tag }) => (
                            <small key={address + tag}>
                              {" "}
                              · {t("insideServiceTag", { address, tag })}
                            </small>
                          ))}
                          {c.witness.outsideTags.map(({ address, tag }) => (
                            <small key={address + tag}>
                              {" "}
                              · {t("outsideServiceTag", { address, tag })}
                            </small>
                          ))}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <details>
                  <summary>{t("legacyRules")}</summary>
                  <pre>{JSON.stringify(entry.snapshot.rules, null, 2)}</pre>
                </details>
                {entry.provenance.length > 0 && (
                  <details>
                    <summary>{t("importRules")}</summary>
                    <ul>
                      {entry.provenance.map((p) => (
                        <li key={p.ruleId}>
                          {p.origin.name} · {p.origin.direction} ·{" "}
                          {p.origin.priority} → <code>{p.ruleId}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <h4>{t("importNotes")}</h4>
                {entry.notes.map((note, position) => {
                  const index = entry.noteIndices?.[position] ?? position;
                  const ack = entry.acknowledgments.find(
                    (a) => a.index === index,
                  );
                  return (
                    <div key={index}>
                      <ImportNote note={note} />
                      {ack ? (
                        <span>
                          {ack.author} · <time dateTime={ack.at}>{ack.at}</time>
                        </span>
                      ) : (
                        set.token &&
                        entry.canResolve !== false &&
                        entry.sourceReview?.action !== "pending" && (
                          <button
                            className="basic-button"
                            onClick={() =>
                              void importAction("acknowledgments", {
                                zoneId: entry.zoneId,
                                index,
                              })
                            }
                          >
                            {t(
                              note.severity === "blocking"
                                ? "resolveImport"
                                : "ackImport",
                            )}
                          </button>
                        )
                      )}
                    </div>
                  );
                })}
              </section>
            ))}
          {artifact.status === "ready" && (
            <>
              <PathImpact review={artifact.toolPaths} />
              {set.token && (
                <PolicyCheck key={set.token + String(set.revision)} set={set} />
              )}
            </>
          )}
          {openAdoptZones.map((z) => (
            <p key={z.id}>
              {z.name} · {t("inventoryAdoptOpen")}
            </p>
          ))}
          <h3>{t("previewEditsTitle")}</h3>
          <ol>
            {artifact.edits.map((e) => (
              <li key={e.revision}>
                {t(labels[e.verb])} ·{" "}
                {e.kind === "folder" && t("folderLayout") + " · "}
                {e.name} <small>{e.id}</small>
                {e.pins && Object.keys(e.pins).length > 0 && (
                  <details>
                    <summary>{t("zonePins")}</summary>
                    <pre>{JSON.stringify(e.pins, null, 2)}</pre>
                  </details>
                )}
              </li>
            ))}
          </ol>
          {"preview" in artifact && (
            <>
              <h3>{t("previewNsgs")}</h3>
              {!artifact.preview.nsgs.length && <p>{t("previewNoChanges")}</p>}
              {artifact.preview.nsgs.map((n) => (
                <details key={n.managedNsgId}>
                  <summary>
                    {t(labels[n.kind])} · {n.managedNsgId} ({n.rules.length})
                  </summary>
                  <ul>
                    {n.rules.map((change) => {
                      const loc =
                        "after" in change ? change.after : change.before;
                      return (
                        <li key={loc.direction + loc.rule.name}>
                          <strong>
                            {t(labels[change.kind])} · {loc.direction} ·{" "}
                            {loc.rule.name}
                          </strong>
                          {"before" in change && (
                            <div>
                              {t("previewBefore")} ·{" "}
                              {ruleLine(change.before.rule)}
                            </div>
                          )}
                          {"after" in change && (
                            <div>
                              {t("previewAfter")} ·{" "}
                              {ruleLine(change.after.rule)}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              ))}
              <h3>{t("previewLinks")}</h3>
              {!artifact.preview.associations.length && (
                <p>{t("previewNoChanges")}</p>
              )}
              <ul>
                {artifact.preview.associations.map((c) => (
                  <li key={("after" in c ? c.after : c.before).subnetId}>
                    {t(labels[c.kind])} ·{" "}
                    {("after" in c ? c.after : c.before).subnetId} ·{" "}
                    {[
                      "before" in c && c.before.managedNsgId,
                      "after" in c && c.after.managedNsgId,
                    ]
                      .filter(Boolean)
                      .join(" → ")}
                  </li>
                ))}
              </ul>
            </>
          )}
          {artifact.status === "blocked" &&
            (artifact.reason === "missingDeployedState" ||
              artifact.reason === "handoverRequired") && (
              <ul>
                {artifact.resources.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            )}
          {artifact.status === "ready" && artifact.plan.steps.length > 0 && (
            <>
              <h3>{t("previewWrites")}</h3>
              <ol>
                {artifact.plan.steps.map((step) => (
                  <li key={step[0]}>
                    <ul>
                      {step.map((id) => {
                        const write = writes.get(id);
                        return (
                          write && (
                            <li key={id}>
                              {t(write.kind)} · {write.resourceId}
                            </li>
                          )
                        );
                      })}
                    </ul>
                  </li>
                ))}
              </ol>
            </>
          )}
          {artifact.status === "blocked" &&
            artifact.reason === "notOrderable" && (
              <ul>
                {artifact.cycle.map((edge) => (
                  <li key={edge.before}>
                    {edge.before} → {edge.after}
                    {edge.crossings.map((c) => (
                      <div key={c.sourceZone + c.destinationZone}>
                        {c.sourceZone} → {c.destinationZone} ·{" "}
                        {c.witness.source} → {c.witness.destination} ·{" "}
                        {c.witness.protocol}/{c.witness.destinationPort}
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
            )}
        </>
      )}
    </dialog>
  );
}

export function DraftBar({
  canEmergency,
  onDiscard,
  management,
}: {
  canEmergency: boolean;
  onDiscard: () => void;
  management: DraftManagement;
}) {
  const t = useText(),
    [set, setCurrent] = useState<Summary | null>(null),
    [review, setReview] = useState(false),
    [conflicts, showConflicts] = useState(false),
    [commit, setCommit] = useState<(Summary & { emergency?: boolean }) | null>(
      null,
    ),
    [refreshing, setRefreshing] = useState(false),
    [failed, setFailed] = useState(false),
    [deleting, setDeleting] = useState(false);
  useEffect(() => {
    let previousId: string | undefined;
    let timer: ReturnType<typeof setTimeout>,
      controller: AbortController | undefined;
    async function load() {
      clearTimeout(timer);
      controller?.abort();
      const current = new AbortController();
      controller = current;
      let delay = 5000;
      try {
        const response = await request("/api/change-sets/current/preview", {
          signal: current.signal,
        });
        const data = (await response.json()) as Summary | null;
        if (current.signal.aborted) return;
        if (previousId && previousId !== data?.setId) {
          setReview(false);
          showConflicts(false);
        }
        previousId = data?.setId;
        setCurrent(data);
        setCommit((opened) =>
          data &&
          !data.conflicts &&
          !data.restrictedConflicts &&
          (opened?.emergency || !data.missingEditorScopes?.length) &&
          opened?.token === data.token &&
          opened.reviewKey === data.reviewKey
            ? opened
            : null,
        );
        setFailed(false);
        setRefreshing(false);
        if (!data) setReview(false);
        else if (data.revision > 0 && !data.summary) delay = 200;
      } catch {
        if (current.signal.aborted) return;
        setFailed(true);
        delay = 1500;
      } finally {
        if (!current.signal.aborted)
          timer = setTimeout(() => void load(), delay);
      }
    }
    const refresh = () => {
      setRefreshing(true);
      void load();
    };
    void load();
    const openHistory = () => {
      setReview(true);
    };
    window.addEventListener(historyReviewEvent, openHistory);
    window.addEventListener(draftChanged, refresh);
    return () => {
      window.removeEventListener(historyReviewEvent, openHistory);
      window.removeEventListener(draftChanged, refresh);
      clearTimeout(timer);
      controller?.abort();
    };
  }, []);
  async function discard() {
    if (!set || !window.confirm(t("confirmDiscard"))) return;
    setDeleting(true);
    try {
      const response = await discardChangeSet(set.token);
      if (response.ok) {
        setCurrent(null);
        setReview(false);
        onDiscard();
      } else window.dispatchEvent(new Event(draftChanged));
    } catch {
      setFailed(true);
    } finally {
      setDeleting(false);
    }
  }
  const selected = management.list?.sets.find((s) => s.current);
  if (!set || (management.list && selected?.id !== set.setId))
    return management.list?.sets.length ? (
      <aside className="draft-bar" aria-label={t("currentSet")}>
        <DraftSwitcher management={management} />
      </aside>
    ) : failed ? (
      <p role="alert">{t("previewUnavailable")}</p>
    ) : null;
  const schedule = set.schedule;
  const summary = refreshing ? null : set.summary;
  const warningId =
    summary?.toolPaths?.hold === "closingToolPath"
      ? "draft-closing-path"
      : undefined;
  return (
    <aside className="draft-bar" aria-label={t("currentSet")}>
      {set.conflicts > 0 && (
        <div role="alert" className="feedback">
          {t("conflictsAfterRebase", { count: set.conflicts })}{" "}
          <button
            className="basic-button"
            onClick={() => {
              showConflicts(true);
            }}
          >
            {t("resolveConflicts")}
          </button>
        </div>
      )}
      {set.restrictedConflicts && (
        <div role="alert">{t("restrictedConflicts")}</div>
      )}
      {conflicts && (
        <Conflicts
          close={() => {
            showConflicts(false);
          }}
          updated={onDiscard}
        />
      )}
      <div aria-live="polite">
        <DraftSwitcher management={management} />
        {set.editCount !== null && set.editCount > 0 && !set.description && (
          <small className="missing-description">
            {t("descriptionMissing")}
          </small>
        )}
        {failed ? (
          <div>{t("previewUnavailable")}</div>
        ) : !set.revision ? null : !summary ? (
          <div>{t("computingPreview")}</div>
        ) : summary.status === "blocked" ? (
          <Blocker summary={summary} />
        ) : (
          <div>
            {summary.waitingForRetranslation && (
              <p>{t("waitingRetranslation")}</p>
            )}
            {summary.layoutOnly && (
              <p>
                {t("folderNoAzureChanges")} · {t("folderNoApproval")}
              </p>
            )}
            {t("previewCounts", {
              nsgs: summary.nsgs ?? 0,
              steps: summary.steps ?? 0,
            })}
          </div>
        )}
      </div>
      {schedule && (
        <div>
          <time dateTime={schedule.at}>
            {schedule.afterRetranslation
              ? t("waitingRetranslation")
              : t("scheduledAt", { at: new Date(schedule.at).toISOString() })}
          </time>
          <button
            className="basic-button"
            onClick={() => {
              setCommit(set);
            }}
          >
            {t("moveSchedule")}
          </button>
          <button
            className="basic-button"
            onClick={() => {
              void request(
                "/api/change-sets/" + set.setId + "/schedule/" + schedule.id,
                { method: "DELETE" },
              )
                .then((r) => {
                  if (!r.ok) setFailed(true);
                  window.dispatchEvent(new Event(draftChanged));
                })
                .catch(() => {
                  setFailed(true);
                });
            }}
          >
            {t("cancelSchedule")}
          </button>
        </div>
      )}
      {warningId && (
        <p role="alert" id={warningId}>
          {t("closingToolPath")}
        </p>
      )}
      <button
        className="basic-button"
        onClick={() => {
          setReview(true);
        }}
        disabled={!set.revision}
      >
        {t("reviewDraft")}
      </button>
      <button
        className="basic-button"
        aria-describedby={warningId}
        disabled={
          failed ||
          refreshing ||
          set.conflicts > 0 ||
          !!set.restrictedConflicts ||
          summary?.status !== "ready" ||
          Boolean(set.missingEditorScopes?.length)
        }
        onClick={() => {
          setCommit(set);
        }}
      >
        {t("commitAction")}
      </button>
      {set.missingEditorScopes && set.missingEditorScopes.length > 0 && (
        <span>
          {t("accessEditorMissing", {
            scopes: set.missingEditorScopes.join(", "),
          })}
        </span>
      )}
      {canEmergency && !summary?.layoutOnly && (
        <button
          className="basic-button"
          disabled={
            failed ||
            refreshing ||
            set.conflicts > 0 ||
            !!set.restrictedConflicts ||
            summary?.status !== "ready"
          }
          onClick={() => {
            setCommit({ ...set, emergency: true });
          }}
        >
          {t("emergencyCommit")}
        </button>
      )}
      {commit && (
        <CommitDialog
          emergency={!!commit.emergency}
          draft={commit}
          close={() => {
            setCommit(null);
          }}
          published={() => {
            setCurrent(null);
            setReview(false);
            setCommit(null);
            onDiscard();
            window.location.hash = "#/versions";
            window.dispatchEvent(new Event(draftChanged));
          }}
        />
      )}
      {set.owned && (
        <button
          className="basic-button"
          disabled={deleting || refreshing}
          onClick={() => void discard()}
        >
          {t("discard")}
        </button>
      )}
      {review && (
        <Review
          key={set.setId + String(set.revision) + (set.reviewKey ?? "")}
          set={{ ...set, summary }}
          close={() => {
            setReview(false);
          }}
        />
      )}
    </aside>
  );
}
