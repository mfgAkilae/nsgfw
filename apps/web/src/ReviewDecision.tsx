import { useCallback, useEffect, useState } from "react";
import { useText } from "./messages.js";
import { isAccessFailure, request } from "./session.js";
import {
  StepUpDialog,
  type StepUpChallenge,
  type StepUpOutcome,
} from "./StepUpDialog.js";
import {
  useWriterHandover,
  WriterHandover,
  writerCheckIds,
} from "./WriterHandover.js";
import { draftChanged } from "./draft-events.js";
import {
  TerraformCommitReview,
  terraformConfirmationKey,
  useTerraformCommitRoots,
} from "./TerraformCommit.js";
import {
  PolicyCheck,
  WaivedBy,
  WaiverList,
  type PrecheckWaiver,
  type WaiverNote,
} from "./PrecheckWaivers.js";

export interface ReviewEntry {
  id: string;
  revision: number;
  state: "submitted" | "approved";
  canApprove: boolean;
  claimKind?: "inventoryAdopt";
  canClaim: boolean;
  retranslation?: boolean;
  policyPending?: boolean;
  validationBlocked?: boolean;
  proposalCommit?: { token: string; description: string };
  canReview: boolean;
  policy?: {
    revision: number;
    findings: {
      resourceId: string;
      effect: string;
      displayName?: string;
      reason?: string;
      waiver?: WaiverNote;
    }[];
    unverifiedDeletes: string[];
  };
  waivers?: PrecheckWaiver[];
  canWaive?: boolean;
  canReject: boolean;
  canWithdraw: boolean;
  scopes: {
    scope: string;
    environment?: string;
    name: string;
    excludedAuthor: boolean;
    level: "none" | "approver" | "four-eyes";
    missing: boolean;
    approvals: { approver: string; at: string; revision: number }[];
  }[];
}
export function useReviews() {
  const [entries, setEntries] = useState<ReviewEntry[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active: AbortController | undefined;
    const load = () => {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      void request("/api/change-sets/reviews", { signal: controller.signal })
        .then((r) => r.json() as Promise<ReviewEntry[]>)
        .then((rows) => {
          if (!controller.signal.aborted) {
            setEntries(rows);
            setReady(true);
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof Error && isAccessFailure(error)) setReady(false);
        });
    };
    load();
    window.addEventListener(draftChanged, load);
    const timer = setInterval(load, 5000);
    return () => {
      active?.abort();
      window.removeEventListener(draftChanged, load);
      clearInterval(timer);
    };
  }, []);
  return { entries, ready };
}
export function ReviewDecision({
  id,
  revision,
  owned,
  approvalKey,
  description: initialDescription,
  ticket,
  closing,
  draftPolicyCheck = false,
}: {
  id: string;
  revision: number;
  owned: boolean;
  approvalKey: string | undefined;
  description: string;
  ticket: string;
  closing: boolean;
  draftPolicyCheck?: boolean;
}) {
  const t = useText(),
    { entries, ready } = useReviews(),
    entry = entries.find((e) => e.id === id && e.revision === revision);
  const {
    review: handover,
    loading: loadingHandover,
    failed: handoverFailed,
    refresh,
  } = useWriterHandover(id, revision);
  const [checks, setChecks] = useState<{ key?: string; ids: Set<string> }>();
  const checked = checks?.key === handover?.key ? checks?.ids : undefined;
  const canSubmit = ready && owned && (!entry || handover?.stale);
  function toggle(id: string) {
    const ids = new Set(checked);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    setChecks({ ...(handover?.key && { key: handover.key }), ids });
  }
  const [description, setDescription] = useState(initialDescription);
  const terraform = useTerraformCommitRoots(
    id,
    revision,
    Boolean(entry?.proposalCommit),
  );
  const [terraformConfirmed, setTerraformConfirmed] = useState<string[]>([]);
  const [terraformChanged, setTerraformChanged] = useState(false);
  const openRoots = terraform.roots?.filter((root) => root.open) ?? [];
  const [comment, setComment] = useState(""),
    [busy, setBusy] = useState(false),
    [previewChanged, setPreviewChanged] = useState(false),
    [evidenceChanged, setEvidenceChanged] = useState(false),
    [failed, setFailed] = useState(false),
    [policyDenied, setPolicyDenied] = useState(false),
    // The cause of a failed Stage 1 pre-check; a reload does not resolve it.
    [precheck, setPrecheck] = useState<string>(),
    [challenge, setChallenge] = useState<StepUpChallenge>(),
    // The Review list read before a recorded decision still offers it; a
    // second click would record and audit it again.
    [settled, setSettled] = useState<ReviewEntry[]>(),
    blocked = busy || settled === entries;
  const finish = useCallback((outcome: StepUpOutcome) => {
    setChallenge(undefined);
    setFailed(outcome === "claim" || outcome === "failed");
    window.dispatchEvent(new Event(draftChanged));
  }, []);
  async function commitProposal(proposal: ReviewEntry["proposalCommit"]) {
    if (!proposal) return;
    setBusy(true);
    setTerraformChanged(false);
    setPrecheck(undefined);
    try {
      const response = await fetch("/api/versions", {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          setId: id,
          revision,
          ...proposal,
          ...(openRoots.length && {
            terraformConfirmations: openRoots.map((root) => ({
              environmentId: root.environmentId,
              root: root.root,
              reviewed: root.reviewed,
            })),
          }),
        }),
      });
      const error =
        response.status === 409 || response.status === 403
          ? ((await response.json().catch(() => null)) as {
              reason?: string;
              detail?: string;
            } | null)
          : null;
      if (error?.reason === "precheckFailed") {
        setFailed(false);
        setPrecheck(error.detail ?? "");
        return;
      }
      // A refused root shows again, with why it cannot be confirmed.
      if (
        error?.reason === "terraformConfirmationRequired" ||
        error?.reason === "terraformConfirmationForbidden"
      ) {
        setTerraformChanged(error.reason === "terraformConfirmationRequired");
        setTerraformConfirmed([]);
        terraform.refresh();
        return;
      }
      setFailed(!response.ok);
      if (response.ok) {
        setSettled(entries);
        window.dispatchEvent(new Event(draftChanged));
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  async function decide(
    decision: "submit" | "approve" | "withdraw" | "reject",
  ) {
    setBusy(true);
    setEvidenceChanged(false);
    setPreviewChanged(false);
    setPolicyDenied(false);
    setFailed(false);
    try {
      if (decision === "submit" && !initialDescription.trim()) {
        const list = await request("/api/change-sets", {});
        const { token } = (await list.json()) as { token: string };
        await request("/api/change-sets/" + id + "/details", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, description, ticket }),
        });
      }
      const response = await fetch("/api/change-sets/" + id + "/decision", {
        method: "POST",
        headers: { "content-type": "application/json", prefer: "interactive" },
        body: JSON.stringify({
          decision,
          ...(decision === "approve" && { approvalKey }),
          revision,
          comment,
          ...(decision === "approve" &&
            handover?.confirmation?.id && {
              handoverConfirmationId: handover.confirmation.id,
            }),
          ...(decision === "submit" &&
            handover?.key &&
            (handover.required || handover.stale) && {
              handoverKey: handover.key,
            }),
        }),
      });
      if (response.status === 428) {
        const data = (await response.json()) as {
          state: string;
          location: string;
        };
        setChallenge({ ...data, description: t("approveReview") });
      } else if (!response.ok) {
        const error = (await response.json().catch(() => null)) as {
          reason?: string;
        } | null;
        if (error?.reason === "policyDenied") setPolicyDenied(true);
        else if (error?.reason === "previewChanged") {
          setPreviewChanged(true);
          window.dispatchEvent(new Event(draftChanged));
        } else if (error?.reason === "writerHandoverChanged") {
          setEvidenceChanged(true);
          setChecks(undefined);
          refresh();
        } else setFailed(true);
      } else {
        setSettled(entries);
        window.dispatchEvent(new Event(draftChanged));
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const byEnvironment = new Map<string, ReviewEntry["scopes"]>();
  for (const scope of entry?.scopes ?? []) {
    const key = scope.environment ?? "Instance";
    const group = byEnvironment.get(key);
    if (group) group.push(scope);
    else byEnvironment.set(key, [scope]);
  }
  return (
    <section>
      {challenge && <StepUpDialog challenge={challenge} finish={finish} />}
      {policyDenied && <p role="alert">{t("submitPolicyDenied")}</p>}
      {failed && <p role="alert">{t("workspaceFailure")}</p>}
      {precheck !== undefined && (
        <p role="alert">
          {t("schedulePrecheck")}
          {precheck && " " + precheck}
        </p>
      )}
      {previewChanged && <p role="alert">{t("commitStale")}</p>}
      {evidenceChanged && !handover?.stale && (
        <p role="alert">{t("writerHandoverChanged")}</p>
      )}
      {handoverFailed && (
        <button className="basic-button" onClick={refresh}>
          {t("writerReload")}
        </button>
      )}
      {handover && (
        <WriterHandover
          review={handover}
          {...(canSubmit &&
            handover.canConfirm && {
              ...(checked && { checked }),
              toggle,
            })}
        />
      )}
      {canSubmit && (
        <>
          {!initialDescription.trim() && (
            <label>
              {t("commitDescription")}
              <input
                value={description}
                maxLength={2000}
                onChange={(e) => {
                  setDescription(e.target.value);
                }}
              />
            </label>
          )}
          {closing && (
            <label>
              {t("pathReason")}
              <input
                value={comment}
                maxLength={2000}
                onChange={(e) => {
                  setComment(e.target.value);
                }}
              />
            </label>
          )}
          <button
            className="primary-button"
            disabled={
              blocked ||
              loadingHandover ||
              handoverFailed ||
              !description.trim() ||
              (closing && !comment.trim()) ||
              ((handover?.required || handover?.stale) &&
                (!handover.canConfirm ||
                  !writerCheckIds(handover.evidence).every((id) =>
                    checked?.has(id),
                  )))
            }
            onClick={() => void decide("submit")}
          >
            {t("submitReview")}
          </button>
        </>
      )}
      {entry && (
        <>
          <h3>
            {t(
              entry.state === "approved" ? "approvedReview" : "submittedReview",
            )}
          </h3>
          {Array.from(byEnvironment, ([environment, scopes]) => (
            <details open key={environment}>
              <summary>{environment}</summary>
              <ul>
                {scopes.map((r) => (
                  <li key={r.scope}>
                    {r.name} ·{" "}
                    {t(
                      r.level === "none"
                        ? "versionNone"
                        : r.level === "four-eyes"
                          ? "versionFourEyes"
                          : "versionApprover",
                    )}{" "}
                    ·{" "}
                    {t(
                      r.missing
                        ? "missingApproval"
                        : r.level === "none"
                          ? "versionNone"
                          : "approvedReview",
                    )}
                    {r.excludedAuthor && <> · {t("excludedReviewAuthor")}</>}
                    {r.approvals.map((a) => (
                      <span key={a.approver}>
                        {" "}
                        · {a.approver} ·{" "}
                        {a.revision !== revision &&
                          t("approvedEarlierPreview", {
                            revision: a.revision,
                          })}{" "}
                        <time dateTime={a.at}>
                          {new Date(a.at).toLocaleString()}
                        </time>
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            </details>
          ))}
          {entry.policy && (
            <section>
              <h4>
                {t("submittedPolicy", { revision: entry.policy.revision })}
              </h4>
              {!entry.policy.findings.length &&
                !entry.policy.unverifiedDeletes.length && (
                  <p>{t("noPolicyFindings")}</p>
                )}
              <ul>
                {entry.policy.findings.map((f, i) => (
                  <li key={i}>
                    {f.effect} · {f.resourceId}
                    {f.displayName && " · " + f.displayName}
                    {f.reason && " · " + f.reason}
                    {f.waiver && <WaivedBy waiver={f.waiver} />}
                  </li>
                ))}
                {entry.policy.unverifiedDeletes.map((id) => (
                  <li key={id}>
                    {t("policyDeleteUnknown")} · {id}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {entry.canWaive && !draftPolicyCheck ? (
            <PolicyCheck
              key={entry.id + String(entry.revision)}
              set={{ setId: entry.id, revision: entry.revision }}
            />
          ) : (
            entry.waivers && (
              <section>
                <h4>{t("precheckWaivers")}</h4>
                <WaiverList waivers={entry.waivers} />
              </section>
            )
          )}
          {entry.proposalCommit && (
            <>
              {terraformChanged && (
                <p role="alert">{t("commitTerraformChanged")}</p>
              )}
              <TerraformCommitReview
                roots={terraform.roots}
                failed={terraform.failed}
                confirmed={terraformConfirmed}
                setConfirmed={setTerraformConfirmed}
              />
              <button
                disabled={
                  blocked ||
                  terraform.loading ||
                  terraform.failed ||
                  openRoots.some(
                    (root) =>
                      !terraformConfirmed.includes(
                        terraformConfirmationKey(root),
                      ),
                  )
                }
                className="primary-button"
                onClick={() => void commitProposal(entry.proposalCommit)}
              >
                {t("publishVersion")}
              </button>
            </>
          )}
          {entry.canApprove && !handover?.stale && (
            <button
              className="primary-button"
              disabled={
                blocked || !approvalKey || loadingHandover || handoverFailed
              }
              onClick={() => void decide("approve")}
            >
              {t("approveReview")}
            </button>
          )}
          {entry.canWithdraw && (
            <button
              className="basic-button"
              disabled={blocked}
              onClick={() => void decide("withdraw")}
            >
              {t("withdrawReview")}
            </button>
          )}
          {entry.canReject && (
            <label>
              {t("reviewComment")}
              <input
                value={comment}
                maxLength={2000}
                onChange={(e) => {
                  setComment(e.target.value);
                }}
              />
              <button
                className="basic-button"
                disabled={blocked || !comment.trim()}
                onClick={() => void decide("reject")}
              >
                {t("rejectReview")}
              </button>
            </label>
          )}
        </>
      )}
    </section>
  );
}
