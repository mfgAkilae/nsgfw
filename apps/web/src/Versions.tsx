import {
  ApprovalComparison,
  useApprovalComparison,
} from "./ApprovalComparison.js";
import { draftChanged } from "./draft-events.js";
import {
  useEmergencyAction,
  EmergencyDrift,
  type EmergencyPolicy,
} from "./EmergencyReview.js";
import { useWriterHandover, WriterHandover } from "./WriterHandover.js";
import {
  TerraformCommitReview,
  terraformConfirmationKey,
  useTerraformCommitRoots,
} from "./TerraformCommit.js";
import {
  StepUpDialog,
  type StepUpChallenge,
  type StepUpOutcome,
} from "./StepUpDialog.js";
import { LockClosed16Regular } from "@fluentui/react-icons";
import { useEffect, useRef, useState, useCallback } from "react";
import { PathImpact } from "./ToolPaths.js";
import type { PreviewSummary } from "@nsgfw/engine";
import { useIntl } from "react-intl";
import { useText, type MessageId } from "./messages.js";
import { request } from "./session.js";
import { usePrecheckWaivers, WaivedBy, WaiverList } from "./PrecheckWaivers.js";
import "./versions.css";
import { VersionDeploymentBadges } from "./Deployments.js";
import { useDeploymentRead } from "./deployment-api.js";
import type { DeploymentEnvironment } from "@nsgfw/model/deployments";
import { HistoryDialog, type HistoryTarget } from "./HistoryDialog.js";

type Level = "none" | "approver" | "four-eyes";
const levelNames = {
  none: "versionNone",
  approver: "versionApprover",
  "four-eyes": "versionFourEyes",
} as const;
export function ApprovalSetting({ fresh }: { fresh: boolean }) {
  const t = useText(),
    [level, setLevel] = useState<Level | null>(null),
    [saved, setSaved] = useState<Level | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [done, setDone] = useState(false),
    [revision, setRevision] = useState(0),
    [challenge, setChallenge] = useState<StepUpChallenge>(),
    [stepError, setStepError] = useState<
      "stepUpFailed" | "stepUpClaimFailed"
    >();
  const finishStepUp = useCallback((outcome: StepUpOutcome) => {
    setChallenge(undefined);
    if (outcome === "cancelled") return;
    if (outcome === "done") setDone(true);
    else
      setStepError(outcome === "claim" ? "stepUpClaimFailed" : "stepUpFailed");
    setRevision((n) => n + 1);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void request("/api/instance/approval", { signal: controller.signal })
      .then((r) => r.json() as Promise<{ level: Level; chosen: boolean }>)
      .then((r) => {
        if (!controller.signal.aborted) {
          setLevel(r.level);
          setSaved(r.chosen ? r.level : null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [revision]);
  async function save() {
    if (!level) return;
    setStepError(undefined);
    setBusy(true);
    setError(false);
    setDone(false);
    try {
      const response = await fetch("/api/instance/approval", {
        method: "PUT",
        headers: { "content-type": "application/json", prefer: "interactive" },
        body: JSON.stringify({ level }),
      });
      if (response.status === 428) {
        const pending = (await response.json()) as {
          state: string;
          location: string;
        };
        setChallenge({
          ...pending,
          description: t("versionPolicy") + " · " + t(levelNames[level]),
        });
        return;
      }
      if (!response.ok) throw new Error("Approval level update failed");
      setSaved(level);
      setDone(true);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="version-policy">
      {challenge && (
        <StepUpDialog challenge={challenge} finish={finishStepUp} />
      )}
      {stepError && <span role="alert">{t(stepError)}</span>}
      <label>
        {t("versionPolicy")}
        <select
          disabled={!level || busy}
          value={level ?? ""}
          onChange={(e) => {
            setLevel(e.target.value as Level);
            setDone(false);
          }}
        >
          {!level && <option value="" />}
          {(Object.keys(levelNames) as Level[]).map((l) => (
            <option key={l} value={l}>
              {t(levelNames[l])}
            </option>
          ))}
        </select>
      </label>
      <button
        className="basic-button"
        disabled={!level || level === saved || busy}
        onClick={() => void save()}
      >
        {!fresh && <LockClosed16Regular aria-hidden="true" />}{" "}
        {t("versionPolicyApply")}
      </button>
      {error && <span role="alert">{t("versionFailure")}</span>}
      {done && <span role="status">{t("versionPolicySaved")}</span>}
    </section>
  );
}
const commitErrors: Partial<Record<string, MessageId>> = {
  approvalRequired: "commitApproval",
  precheckWaiversChanged: "commitWaiversChanged",
  adminRequired: "emergencyUnavailable",
  policyReviewChanged: "emergencyReviewChanged",
  pastExpiry: "pastExpiry",
  precheckFailed: "schedulePrecheck",
  missingToolPaths: "missingToolPaths",
  unknownToolPath: "unknownToolPath",
  candidateUnavailable: "candidateUnavailable",
  terraformConfirmationRequired: "commitTerraformChanged",
  terraformConfirmationForbidden: "commitTerraformForbidden",
  rebaseRequired: "commitRebase",
  invalidFolder: "invalidFolder",
  busy: "commitBusy",
  unknown: "versionFailure",
};
export function CommitDialog({
  emergency,
  draft,
  close,
  published,
}: {
  emergency: boolean;
  draft: {
    schedule?: { id: string; at: string; afterRetranslation?: boolean };
    folderEditsSinceApproval?: {
      revision: number;
      name: string;
      verb: "create" | "edit" | "move" | "delete";
    }[];
    token: string;
    revision: number;
    setId: string;
    summary: PreviewSummary | null;
    description: string;
    ticket: string;
  };
  close: () => void;
  published: () => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null),
    [later, setLater] = useState(
      !emergency && !!draft.schedule && !draft.schedule.afterRetranslation,
    ),
    [when, setWhen] = useState(
      draft.schedule
        ? new Date(draft.schedule.at).toISOString().slice(0, 16)
        : "",
    ),
    [confirmed, setConfirmed] = useState(false),
    [enteredPathReason, setPathReason] = useState<string>(),
    [description, setDescription] = useState(draft.description),
    [ticket, setTicket] = useState(draft.ticket),
    [busy, setBusy] = useState(false),
    [reason, setReason] = useState(""),
    [detail, setDetail] = useState(""),
    [scopes, setScopes] = useState<string[]>([]);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const comparisons = useApprovalComparison(draft.setId, draft.revision);
  const { waivers: precheckWaivers } = usePrecheckWaivers(draft.setId);
  const waiversInForce = precheckWaivers.filter((w) => w.applies),
    waiversLapsed = precheckWaivers.filter((w) => !w.applies);
  const action = useEmergencyAction();
  const [emergencyReason, setEmergencyReason] = useState(""),
    [policy, setPolicy] = useState<EmergencyPolicy>(),
    [waivers, setWaivers] = useState<Record<string, string>>({}),
    [policyFailed, setPolicyFailed] = useState(false),
    [policyRun, refreshPolicy] = useState(0);
  const pathReason = enteredPathReason ?? (emergency ? emergencyReason : "");

  useEffect(() => {
    if (!emergency) return;
    setPolicy(undefined);
    setWaivers({});
    setPolicyFailed(false);
    const run = new AbortController();
    void request(
      `/api/change-sets/${draft.setId}/previews/${String(draft.revision)}/emergency`,
      { method: "POST", signal: run.signal },
    )
      .then((r) => r.json() as Promise<EmergencyPolicy>)
      .then((data) => {
        if (!run.signal.aborted) setPolicy(data);
      })
      .catch(() => {
        if (!run.signal.aborted) setPolicyFailed(true);
      });
    return () => {
      run.abort();
    };
  }, [draft.setId, draft.revision, draft.token, emergency, policyRun]);
  const handover = useWriterHandover(draft.setId, draft.revision);
  const terraform = useTerraformCommitRoots(draft.setId, draft.revision);
  const [terraformConfirmed, setTerraformConfirmed] = useState<string[]>([]);
  const openRoots = terraform.roots?.filter((root) => root.open) ?? [];
  const review = draft.summary?.toolPaths;
  const closing = review?.hold === "closingToolPath";
  const incomplete =
    (emergency &&
      (!emergencyReason.trim() ||
        !policy ||
        policy.blockingKeys.some((k) => !waivers[k]?.trim()))) ||
    !description.trim() ||
    !comparisons ||
    comparisons.failed ||
    (later && (!when || !(Date.parse(when + "Z") > Date.now()))) ||
    (closing && (!confirmed || !pathReason.trim())) ||
    handover.loading ||
    handover.failed ||
    terraform.loading ||
    terraform.failed ||
    openRoots.some(
      (root) => !terraformConfirmed.includes(terraformConfirmationKey(root)),
    ) ||
    handover.review?.stale ||
    (handover.review?.required && !handover.review.confirmation);
  async function commit() {
    if (busy || incomplete) return;
    setBusy(true);
    setReason("");
    try {
      const payload = {
        ...(emergency &&
          policy && {
            emergency: {
              reason: emergencyReason,
              reviewKey: policy.reviewKey,
              waivers,
            },
          }),
        ...(later && {
          schedule: {
            at: new Date(when + "Z").toISOString(),
            ...(draft.schedule && { previousId: draft.schedule.id }),
          },
        }),
        setId: draft.setId,
        token: draft.token,
        revision: draft.revision,
        description,
        ticket,
        ...(handover.review?.confirmation?.id && {
          handoverConfirmationId: handover.review.confirmation.id,
        }),
        ...(closing && {
          toolPathConfirmation: {
            reviewKey: review.reviewKey,
            reason: pathReason.trim(),
          },
        }),
        ...(openRoots.length && {
          terraformConfirmations: openRoots.map((root) => ({
            environmentId: root.environmentId,
            root: root.root,
            reviewed: root.reviewed,
          })),
        }),
      };
      const response = emergency
        ? await action.send(
            "/api/versions/emergency",
            payload,
            t("emergencyCommit"),
          )
        : await fetch(later ? "/api/versions/schedule" : "/api/versions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
      if (!response) return;
      if (!response.ok) {
        const result = (await response.json()) as {
          reason?: string;
          detail?: string;
          scopes?: string[];
        };
        setScopes(result.scopes ?? []);
        setDetail(result.detail ?? "");
        setReason(result.reason ?? "unknown");
        if (result.reason === "policyReviewChanged")
          refreshPolicy((n) => n + 1);
        if (result.reason === "writerHandoverChanged") handover.refresh();
        if (
          result.reason === "terraformConfirmationRequired" ||
          result.reason === "terraformConfirmationForbidden"
        ) {
          setTerraformConfirmed([]);
          terraform.refresh();
        }
        return;
      }
      if (response.status === 202) {
        close();
        window.dispatchEvent(new Event(draftChanged));
      } else published();
    } catch {
      setReason("unknown");
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="version-commit"
      aria-labelledby="version-commit-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else close();
      }}
    >
      {action.dialog}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void commit();
        }}
      >
        <h2 id="version-commit-title">
          {t(emergency ? "emergencyCommit" : "commitDialog")}
        </h2>
        {emergency && (
          <>
            <label>
              {t("emergencyReason")}
              <textarea
                maxLength={2000}
                required
                value={emergencyReason}
                onChange={(e) => {
                  setEmergencyReason(e.target.value);
                }}
              />
            </label>
            <h3>{t("policyFindings")}</h3>
            {policyFailed && (
              <p role="alert">
                {t("emergencyUnavailable")}{" "}
                <button
                  type="button"
                  onClick={() => {
                    refreshPolicy((n) => n + 1);
                  }}
                >
                  {t("checkPolicies")}
                </button>
              </p>
            )}
            {policy && (
              <>
                <EmergencyDrift resourceIds={policy.resourceIds} />
                {!policy.findings.length && <p>{t("noPolicyFindings")}</p>}
                {policy.unverifiedDeletes?.map((id) => (
                  <p key={id}>
                    {t("policyDeleteUnknown")} ·{" "}
                    {id || t("restrictedConflictValue")}
                  </p>
                ))}
                {policy.findings.map((f, i) => (
                  <section key={i}>
                    <p>
                      {f.effect} ·{" "}
                      {f.resourceId || t("restrictedConflictValue")} ·{" "}
                      {f.displayName} {f.reason}
                      {f.assignmentId && <small>{f.assignmentId}</small>}
                      {f.ruleId && <small>Rule {f.ruleId}</small>}
                    </p>
                    {f.waiver && <WaivedBy waiver={f.waiver} />}
                    {policy.blockingKeys.includes(f.key) && (
                      <>
                        <label>
                          <input
                            type="checkbox"
                            checked={f.key in waivers}
                            onChange={(e) => {
                              setWaivers(
                                e.target.checked
                                  ? { ...waivers, [f.key]: emergencyReason }
                                  : Object.fromEntries(
                                      Object.entries(waivers).filter(
                                        ([key]) => key !== f.key,
                                      ),
                                    ),
                              );
                            }}
                          />
                          {t("waiveFinding")}
                        </label>
                        {f.key in waivers && (
                          <label>
                            {t("waiverReason")}
                            <input
                              required
                              maxLength={2000}
                              value={waivers[f.key]}
                              onChange={(e) => {
                                setWaivers({
                                  ...waivers,
                                  [f.key]: e.target.value,
                                });
                              }}
                            />
                          </label>
                        )}
                      </>
                    )}
                  </section>
                ))}
              </>
            )}
          </>
        )}
        {comparisons?.failed && <p role="alert">{t("previewUnavailable")}</p>}
        {comparisons && (
          <ApprovalComparison
            changes={comparisons.changes}
            description={description}
            ticket={ticket}
            compact
          />
        )}
        {draft.summary?.waitingForRetranslation && (
          <p>
            {t(emergency ? "emergencyRetranslation" : "waitingRetranslation")}
          </p>
        )}
        {!emergency && (
          <label>
            <input
              type="checkbox"
              checked={later}
              onChange={(e) => {
                setLater(e.target.checked);
              }}
            />
            {t("scheduleCommit")}
          </label>
        )}
        {later && (
          <label>
            {t("scheduleTime")}
            <input
              type="datetime-local"
              required
              value={when}
              onChange={(e) => {
                setWhen(e.target.value);
              }}
            />
          </label>
        )}
        {waiversInForce.length > 0 && (
          <section>
            <h3>{t("waiversInForce")}</h3>
            <WaiverList waivers={waiversInForce} />
          </section>
        )}
        {waiversLapsed.length > 0 && (
          <section>
            <h3>{t("waiversNoLongerApply")}</h3>
            <WaiverList waivers={waiversLapsed} />
          </section>
        )}
        {!!draft.folderEditsSinceApproval?.length && (
          <section>
            <h3>{t("folderEditsSinceApproval")}</h3>
            <ul>
              {draft.folderEditsSinceApproval.map(
                ({ revision, name, verb }) => (
                  <li key={revision}>
                    {t(
                      (
                        {
                          create: "previewAdded",
                          edit: "previewChanged",
                          move: "previewMoved",
                          delete: "previewRemoved",
                        } as const
                      )[verb],
                    )}{" "}
                    · {name || t("outsideFolders")}
                  </li>
                ),
              )}
            </ul>
          </section>
        )}
        <label>
          {t("commitDescription")}
          <textarea
            required
            maxLength={2000}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
            }}
          />
        </label>
        <label>
          {t("commitTicket")}
          <input
            maxLength={256}
            value={ticket}
            onChange={(e) => {
              setTicket(e.target.value);
            }}
          />
        </label>
        {review?.hold && <PathImpact review={review} />}
        {handover.failed && (
          <button
            type="button"
            className="basic-button"
            onClick={handover.refresh}
          >
            {t("writerReload")}
          </button>
        )}
        {handover.review && <WriterHandover review={handover.review} />}
        <TerraformCommitReview
          roots={terraform.roots}
          failed={terraform.failed}
          confirmed={terraformConfirmed}
          setConfirmed={setTerraformConfirmed}
        />
        {handover.review?.required && !handover.review.confirmation && (
          <p role="alert">{t("writerSubmitRequired")}</p>
        )}
        {closing && (
          <>
            <label>
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(ev) => {
                  setConfirmed(ev.target.checked);
                }}
              />
              {t("pathConfirm")}
            </label>
            <label>
              {t("pathReason")}
              <textarea
                required
                maxLength={2000}
                value={pathReason}
                onChange={(ev) => {
                  setPathReason(ev.target.value);
                }}
              />
            </label>
          </>
        )}
        {reason && (
          <p role="alert">
            {reason === "editorRequired"
              ? t("accessEditorMissing", { scopes: scopes.join(", ") })
              : t(
                  reason === "writerHandoverChanged"
                    ? "writerHandoverChanged"
                    : (commitErrors[reason] ?? "commitStale"),
                )}
            {reason === "precheckFailed" && detail && " " + detail}
          </p>
        )}
        <footer>
          <button
            className="basic-button"
            disabled={busy}
            type="button"
            onClick={close}
          >
            {t("cancel")}
          </button>
          <button className="basic-button" disabled={busy || incomplete}>
            {t(
              busy
                ? "publishingVersion"
                : later
                  ? "saveSchedule"
                  : emergency
                    ? "emergencyCommit"
                    : draft.summary?.waitingForRetranslation
                      ? "afterRetranslation"
                      : "publishVersion",
            )}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

interface Difference {
  kind: string;
  id: string;
  change: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
}
const changeMessage = {
  added: "previewAdded",
  removed: "previewRemoved",
  changed: "previewChanged",
} as const;
function differenceName(row: Difference) {
  const value = row.after ?? row.before;
  if (value && typeof value === "object") {
    if ("name" in value && typeof value.name === "string") return value.name;
    if (
      "rule" in value &&
      value.rule &&
      typeof value.rule === "object" &&
      "name" in value.rule
    )
      return String(value.rule.name);
  }
  return row.id;
}
export function Versions({
  canExport,
  canEdit,
  environments,
}: {
  environments: DeploymentEnvironment[];
  canExport: boolean;
  canEdit: boolean;
}) {
  const t = useText(),
    intl = useIntl(),
    [target, setTarget] = useState<HistoryTarget | null>(null),
    versionRead = useDeploymentRead("/api/versions"),
    versions = versionRead?.data ?? [],
    [from, setFrom] = useState<number | null>(null),
    [to, setTo] = useState<number | null>(null),
    [diff, setDiff] = useState<Difference[] | null>(null),
    [error, setError] = useState(false);
  useEffect(() => {
    const rows = versionRead?.data;
    if (!rows?.length) return;
    setFrom((value) => value ?? (rows[1] ?? rows[0])?.number ?? null);
    setTo((value) => value ?? rows[0]?.number ?? null);
  }, [versionRead]);
  useEffect(() => {
    if (from === null || to === null) return;
    const controller = new AbortController();
    setDiff(null);
    setError(false);
    void request(
      "/api/versions/compare?from=" + String(from) + "&to=" + String(to),
      { signal: controller.signal },
    )
      .then((r) => r.json() as Promise<{ changes: Difference[] }>)
      .then((r) => {
        if (!controller.signal.aborted) setDiff(r.changes);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [from, to]);
  const choices = versions.map((v) => (
    <option key={v.number} value={v.number}>
      V{v.number}
    </option>
  ));
  return (
    <section className="version-history">
      {target && canEdit && (
        <HistoryDialog
          target={target}
          close={() => {
            setTarget(null);
          }}
        />
      )}
      {(error || versionRead?.failed) && (
        <p role="alert">{t("versionFailure")}</p>
      )}
      <div className="version-table">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>{t("versionReason")}</th>
              <th>{t("versionActor")}</th>
              <th>{t("versionTime")}</th>
              <th>{t("versionEngine")}</th>
              <th>{t("deployments")}</th>
              {canExport && <th>{t("versionExport")}</th>}
              {canEdit && <th>{t("historyActions")}</th>}
            </tr>
          </thead>
          <tbody>
            {versions.map((v) => (
              <tr key={v.number}>
                <th>V{v.number}</th>
                <td>
                  {v.description ??
                    t(v.number === 0 ? "versionGenesis" : "versionLegacy")}
                  {v.ticket && <small>{v.ticket}</small>}
                  {v.emergencyReview ? (
                    <details>
                      <summary>
                        {t(v.emergency ? "emergencyCommit" : "retranslation")} ·{" "}
                        {t(
                          v.emergencyReview.rejected
                            ? "rejectedReview"
                            : v.emergencyReview.scopes.some(
                                  (r) => r.decision === "pending",
                                )
                              ? "missingApproval"
                              : "approvedReview",
                        )}
                      </summary>
                      <p>{v.emergencyReview.reason}</p>
                      {v.emergencyReview.scopes.map((r) => (
                        <p key={r.scope}>
                          {r.scope} ·{" "}
                          {t(
                            r.decision === "approve"
                              ? "approvedReview"
                              : r.decision === "reject"
                                ? "rejectedReview"
                                : "missingApproval",
                          )}{" "}
                          {r.actor}
                        </p>
                      ))}
                    </details>
                  ) : (
                    v.emergency && <span>{t("emergencyCommit")}</span>
                  )}
                  {v.historyAction && v.historyVersion !== null && (
                    <small>
                      {t(
                        v.historyAction === "restore"
                          ? "historyRestore"
                          : "historyRevert",
                        { version: v.historyVersion },
                      )}
                    </small>
                  )}
                </td>
                <td>{v.actor ?? "—"}</td>
                <td>
                  {v.committedAt && (
                    <time dateTime={v.committedAt}>
                      {intl.formatDate(new Date(v.committedAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </time>
                  )}
                </td>
                <td>{v.engineVersion ?? "—"}</td>
                <td>
                  <VersionDeploymentBadges
                    version={v.number}
                    badges={v.deployments}
                    environments={environments}
                  />
                </td>
                {canExport && (
                  <td>
                    <a
                      href={`/api/versions/${String(v.number)}/export`}
                      download
                      aria-label={t("downloadVersion", { version: v.number })}
                    >
                      JSON
                    </a>
                  </td>
                )}
                {canEdit && (
                  <td>
                    {(["restore", "revert"] as const).map(
                      (action) =>
                        (action === "restore"
                          ? v.number !== versions[0]?.number
                          : v.committedAt !== null) && (
                          <button
                            key={action}
                            className="basic-button"
                            onClick={() => {
                              setTarget({ action, version: v.number });
                            }}
                          >
                            {t(
                              action === "restore"
                                ? "historyRestore"
                                : "historyRevert",
                              { version: v.number },
                            )}
                          </button>
                        ),
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {versions.length > 1 && (
        <>
          <h2>{t("versionCompare")}</h2>
          <div className="version-controls">
            <label>
              {t("versionFrom")}
              <select
                value={from ?? ""}
                onChange={(e) => {
                  setFrom(Number(e.target.value));
                }}
              >
                {choices}
              </select>
            </label>
            <label>
              {t("versionTo")}
              <select
                value={to ?? ""}
                onChange={(e) => {
                  setTo(Number(e.target.value));
                }}
              >
                {choices}
              </select>
            </label>
          </div>
          {diff === null ? (
            !error && <p role="status">{t("versionCompareLoading")}</p>
          ) : diff.length === 0 ? (
            <p>{t("versionSame")}</p>
          ) : (
            diff.map((row) => (
              <details key={JSON.stringify([row.kind, row.id])}>
                <summary>
                  {t(changeMessage[row.change])} · {row.kind} ·{" "}
                  {differenceName(row)}
                </summary>
                <div className="version-values">
                  {["before", "after"].map((side) => {
                    const value = side === "before" ? row.before : row.after;
                    return (
                      value !== undefined && (
                        <div key={side}>
                          <strong>
                            {t(
                              side === "before"
                                ? "versionBefore"
                                : "versionAfter",
                            )}
                          </strong>
                          <pre>{JSON.stringify(value, null, 2)}</pre>
                        </div>
                      )
                    );
                  })}
                </div>
              </details>
            ))
          )}
        </>
      )}
    </section>
  );
}
