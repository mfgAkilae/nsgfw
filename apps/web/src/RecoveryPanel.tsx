import { useRecoveryDifferences } from "./RecoveryDifferences.js";
import {
  StepUpDialog,
  type StepUpChallenge,
  type StepUpOutcome,
} from "./StepUpDialog.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useText } from "./messages.js";
import { request, type RecoveryStatus, type Session } from "./session.js";

export type ArmedPullRequest = {
  environmentId: string;
  environmentName: string;
  number: number;
  url: string;
  error: string | null;
};

export function ArmedPullRequests({
  pulls,
}: {
  pulls: ArmedPullRequest[] | null | undefined;
}) {
  const t = useText();
  if (pulls === null)
    return (
      <section>
        <h4>{t("recoveryArmedPulls")}</h4>
        <p>{t("recoveryArmedUnread")}</p>
      </section>
    );
  if (!pulls?.length) return null;
  return (
    <section>
      <h4>{t("recoveryArmedPulls")}</h4>
      <p>{t("recoveryArmedHelp")}</p>
      <ul>
        {pulls.map((pull) => (
          <li key={pull.environmentId + "/" + String(pull.number)}>
            <strong>{pull.environmentName}</strong> ·{" "}
            <a href={pull.url} target="_blank" rel="noreferrer">
              #{pull.number}
            </a>
            {pull.error && " · " + pull.error}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function RecoveryPanel({
  canStart = false,
  handoversOnly = false,
}: {
  canStart?: boolean;
  handoversOnly?: boolean;
}) {
  const client = useQueryClient(),
    t = useText();
  const session = client.getQueryData<Session>(["session"]);
  const [reason, setReason] = useState(""),
    [editing, setEditing] = useState(false),
    [challenge, setChallenge] = useState<StepUpChallenge>(),
    [stepFailed, setStepFailed] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (editing) confirm.current?.showModal();
  }, [editing]);
  const finish = useCallback(
    (outcome: StepUpOutcome) => {
      setChallenge(undefined);
      setStepFailed(outcome === "failed" || outcome === "claim");
      if (outcome === "done")
        void client.invalidateQueries({ queryKey: ["recovery-workspace"] });
      if (outcome === "done")
        void client.invalidateQueries({ queryKey: ["instance-recovery"] });
    },
    [client],
  );
  const status = useQuery({
    queryKey: ["instance-recovery"],
    queryFn: async ({ signal }) =>
      (
        await request("/api/instance/recovery", { signal })
      ).json() as Promise<RecoveryStatus>,
    refetchInterval: 30000,
  });
  const differences = useRecoveryDifferences(
    editing ? status.data?.since : undefined,
  );
  const workspace = useQuery({
    queryKey: [
      "recovery-workspace",
      status.data?.since,
      status.data?.identityDecisionRequired,
    ],
    enabled:
      session?.status === "signed-in" && session.role === "InstanceAdmin",
    queryFn: async ({ signal }) =>
      (
        await request("/api/instance/recovery/workspace", { signal })
      ).json() as Promise<{
        summary: {
          databaseVersion: number;
          azureVersion: number | null;
          nextVersion: string;
          lastEnd: string | null;
          lastReason: string | null;
          auditId: string | null;
          restoredHash: string | null;
        };
        identity: null | {
          objectId: string;
          clientId: string;
          recordedObject: string;
          recordedClient: string;
        };
        handovers: {
          id: string;
          name: string;
          deploymentMode: "ARM" | "Terraform";
          previous: string;
          current: string;
          zones: string[];
          resources: string[] | null;
        }[];
        armedPullRequests: ArmedPullRequest[] | null;
      }>,
  });
  const [shutDown, setShutDown] = useState(false),
    [noRestart, setNoRestart] = useState(false);
  const choose = useMutation({
    mutationFn: async (action: "move" | "copy") => {
      const identity = workspace.data?.identity;
      if (!identity) throw Error("Missing identity");
      const response = await fetch("/api/instance/recovery/identity", {
        method: "POST",
        headers: { "Content-Type": "application/json", prefer: "interactive" },
        body: JSON.stringify({
          action,
          since: status.data?.since,
          objectId: identity.objectId,
          clientId: identity.clientId,
          shutDown,
          noRestart,
        }),
      });
      if (response.status !== 428) throw Error("Identity decision failed");
      const { state, location } = (await response.json()) as StepUpChallenge;
      setChallenge({
        state,
        location,
        description: t(action === "move" ? "recoveryMove" : "recoveryCopy"),
      });
    },
  });
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const handover = useMutation({
    mutationFn: async (h: { id: string; current: string; name: string }) => {
      const response = await fetch("/api/instance/recovery/handover", {
        method: "POST",
        headers: { "Content-Type": "application/json", prefer: "interactive" },
        body: JSON.stringify({
          instanceId: h.current,
          environmentId: h.id,
          confirmed: confirmed.includes(h.id),
        }),
      });
      if (response.status !== 428) throw Error("Handover challenge failed");
      const { state, location } = (await response.json()) as StepUpChallenge;
      setChallenge({
        state,
        location,
        description: t("recoveryHandover") + " · " + h.name,
      });
    },
  });
  const overdue = useQuery({
    queryKey: ["recovery-expired-rules"],
    enabled:
      !handoversOnly &&
      !canStart &&
      status.data?.mode === "recovery" &&
      session?.status === "signed-in" &&
      session.role === "InstanceAdmin",
    queryFn: async ({ signal }) =>
      (
        await request("/api/instance/rule-expiry", { signal })
      ).json() as Promise<{
        overdueRules?: { id: string; name: string; expiryDate: string }[];
      }>,
    refetchInterval: 60000,
    gcTime: 0,
  });
  const ending = status.data?.mode === "recovery";
  const actionLabel = ending ? "recoveryEnd" : "recoveryStart";
  const start = useMutation({
    mutationFn: async () => {
      setStepFailed(false);
      const response = await fetch(
        ending ? "/api/instance/recovery/end" : "/api/instance/recovery",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            prefer: "interactive",
          },
          body: JSON.stringify({
            reason,
            ...(ending && { since: status.data?.since }),
          }),
        },
      );
      if (response.status === 428) {
        const { state, location } = (await response.json()) as {
          state: string;
          location: string;
        };
        setEditing(false);
        setChallenge({ state, location, description: reason });
        return false;
      }
      if (!response.ok) throw Error("Recovery request failed");
      return true;
    },
    onSuccess: async (done) => {
      if (!done) return;
      await client.invalidateQueries({ queryKey: ["session"] });
      await client.invalidateQueries({ queryKey: ["instance-recovery"] });
    },
  });
  if (handoversOnly && !workspace.data?.handovers.length) return null;
  return (
    <section>
      <h3>{t("recoveryTitle")}</h3>
      {!handoversOnly && status.data && (
        <p>
          {t(
            status.data.mode === "recovery"
              ? "recoveryTitle"
              : status.data.mode === "checking"
                ? "recoveryChecking"
                : "recoveryNormal",
          )}{" "}
          {status.data.since && (
            <time>{new Date(status.data.since).toLocaleString()}</time>
          )}{" "}
          {status.data.reason}
          {status.data.mode === "recovery" &&
            status.data.checkComplete === false && (
              <> · {t("recoveryChecking")}</>
            )}
          {status.data.identityDecisionRequired && (
            <> · {t("recoveryIdentity")}</>
          )}
        </p>
      )}
      {canStart && workspace.data?.summary && (
        <dl>
          {status.data?.since ? (
            <>
              <dt>{t("recoveryVersions")}</dt>
              <dd>
                {workspace.data.summary.databaseVersion} /{" "}
                {workspace.data.summary.azureVersion ?? "—"}
              </dd>
              <dt>{t("recoveryNextVersion")}</dt>
              <dd>{workspace.data.summary.nextVersion}</dd>
              <dt>{t("recoveryAudit")}</dt>
              <dd>
                {workspace.data.summary.auditId} ·{" "}
                <code>{workspace.data.summary.restoredHash}</code>
              </dd>
            </>
          ) : (
            workspace.data.summary.lastEnd && (
              <>
                <dt>{t("recoveryLastEnd")}</dt>
                <dd>
                  <time>
                    {new Date(workspace.data.summary.lastEnd).toLocaleString()}
                  </time>{" "}
                  · {workspace.data.summary.lastReason}
                </dd>
              </>
            )
          )}
        </dl>
      )}
      {canStart && (
        <ArmedPullRequests pulls={workspace.data?.armedPullRequests} />
      )}
      {canStart && workspace.data?.identity && (
        <fieldset>
          <legend>{t("recoveryIdentity")}</legend>
          <p>
            {t("recoveryPrevious")} {workspace.data.identity.recordedObject} /{" "}
            {workspace.data.identity.recordedClient}
          </p>
          <p>
            {t("recoveryRunning")} {workspace.data.identity.objectId} /{" "}
            {workspace.data.identity.clientId}
          </p>
          <label>
            <input
              type="checkbox"
              checked={shutDown}
              onChange={(e) => {
                setShutDown(e.target.checked);
              }}
            />
            {t("recoveryShutdown")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={noRestart}
              onChange={(e) => {
                setNoRestart(e.target.checked);
              }}
            />
            {t("recoveryNoRestart")}
          </label>
          <button
            disabled={!shutDown || !noRestart || choose.isPending}
            onClick={() => {
              choose.mutate("move");
            }}
          >
            {t("recoveryMove")}
          </button>
          <button
            disabled={choose.isPending}
            onClick={() => {
              choose.mutate("copy");
            }}
          >
            {t("recoveryCopy")}
          </button>
        </fieldset>
      )}
      {(canStart || handoversOnly) && !!workspace.data?.handovers.length && (
        <section>
          <h4>{t("recoveryHandovers")}</h4>
          <ul>
            {workspace.data.handovers.map((h) => (
              <li key={h.id}>
                <strong>{h.name}</strong> · {h.zones.join(", ")}
                {h.deploymentMode === "Terraform" && (
                  <p>{t("recoveryHandoverTerraform")}</p>
                )}
                {h.resources ? (
                  <ul>
                    {h.resources.map((resource) => (
                      <li key={resource}>{resource}</li>
                    ))}
                  </ul>
                ) : (
                  <p role="status">{t("failure")}</p>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed.includes(h.id)}
                    onChange={(e) => {
                      setConfirmed(
                        e.target.checked
                          ? [...confirmed, h.id]
                          : confirmed.filter((id) => id !== h.id),
                      );
                    }}
                  />
                  {t("handoverStopped")}
                </label>
                <button
                  disabled={
                    !h.resources ||
                    !confirmed.includes(h.id) ||
                    handover.isPending
                  }
                  onClick={() => {
                    handover.mutate(h);
                  }}
                >
                  {t("recoveryHandover")}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {canStart &&
        session?.status === "signed-in" &&
        session.role === "InstanceAdmin" &&
        status.data &&
        (!ending ||
          (status.data.checkComplete &&
            !status.data.identityDecisionRequired)) &&
        (!editing ? (
          <button
            onClick={() => {
              setEditing(true);
            }}
          >
            {t(actionLabel)}
          </button>
        ) : (
          <dialog
            ref={confirm}
            aria-label={t(actionLabel)}
            onCancel={() => {
              setEditing(false);
            }}
          >
            <form
              onSubmit={(event) => {
                event.preventDefault();
                start.mutate();
              }}
            >
              <p>{t(ending ? "recoveryEndEffect" : "recoveryEffect")}</p>
              {ending && (
                <>
                  {(differences.isError ||
                    !differences.data ||
                    differences.data.incomplete) && (
                    <p role="status">{t("recoveryUnobserved")}</p>
                  )}
                  <ul>
                    {differences.data?.rows
                      .filter((d) => d.present)
                      .map((d) => (
                        <li key={d.revision}>
                          {d.environmentName} · {d.resourceId}
                        </li>
                      ))}
                  </ul>
                  {!!workspace.data?.handovers.length && (
                    <p>
                      {t("recoveryHandovers")}:{" "}
                      {workspace.data.handovers.map((h) => h.name).join(", ")}
                    </p>
                  )}
                </>
              )}
              <label>
                {t(ending ? "recoveryExitReason" : "recoveryReason")}{" "}
                <input
                  required
                  maxLength={500}
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                  }}
                />
              </label>
              <button disabled={!reason.trim() || start.isPending}>
                {t(actionLabel)}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                }}
              >
                {t("cancel")}
              </button>
            </form>
          </dialog>
        ))}
      {!canStart &&
        status.data?.mode === "recovery" &&
        session?.status === "signed-in" &&
        session.role === "InstanceAdmin" &&
        !!overdue.data?.overdueRules?.length && (
          <>
            <h4>{t("recoveryExpired")}</h4>
            <ul>
              {overdue.data.overdueRules.map((r) => (
                <li key={r.id}>
                  {r.name} · {r.expiryDate}
                </li>
              ))}
            </ul>
          </>
        )}
      {challenge && <StepUpDialog challenge={challenge} finish={finish} />}
      {(handover.isError ||
        choose.isError ||
        workspace.isError ||
        status.isError ||
        overdue.isError ||
        start.isError ||
        stepFailed) && <p role="alert">{t("failure")}</p>}
    </section>
  );
}
