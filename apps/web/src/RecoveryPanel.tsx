import {
  StepUpDialog,
  type StepUpChallenge,
  type StepUpOutcome,
} from "./StepUpDialog.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useText } from "./messages.js";
import { request, type RecoveryStatus, type Session } from "./session.js";

export function RecoveryPanel({ canStart = false }: { canStart?: boolean }) {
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
  const overdue = useQuery({
    queryKey: ["recovery-expired-rules"],
    enabled:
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
  const start = useMutation({
    mutationFn: async () => {
      setStepFailed(false);
      const response = await fetch("/api/instance/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json", prefer: "interactive" },
        body: JSON.stringify({ reason }),
      });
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
  return (
    <section>
      <h3>{t("recoveryTitle")}</h3>
      {status.data && (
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
      {canStart &&
        session?.status === "signed-in" &&
        session.role === "InstanceAdmin" &&
        status.data &&
        status.data.mode !== "recovery" &&
        (!editing ? (
          <button
            onClick={() => {
              setEditing(true);
            }}
          >
            {t("recoveryStart")}
          </button>
        ) : (
          <dialog
            ref={confirm}
            aria-label={t("recoveryStart")}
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
              <p>{t("recoveryEffect")}</p>
              <label>
                {t("recoveryReason")}{" "}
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
                {t("recoveryStart")}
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
      {(status.isError || overdue.isError || start.isError || stepFailed) && (
        <p role="alert">{t("failure")}</p>
      )}
    </section>
  );
}
