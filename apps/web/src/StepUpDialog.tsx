import { useEffect, useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { request } from "./session.js";
import { useText } from "./messages.js";
export type StepUpOutcome = "done" | "failed" | "claim" | "cancelled";
export interface StepUpChallenge {
  state: string;
  location: string;
  description: string;
}
export function StepUpDialog({
  challenge,
  finish,
}: {
  challenge: StepUpChallenge;
  finish: (outcome: StepUpOutcome) => void;
}) {
  const t = useText(),
    client = useQueryClient(),
    [waiting, setWaiting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const popup = useRef<Window | null>(null);
  const settled = useRef(false),
    cancelling = useRef(false);
  const completed = useCallback(
    (outcome: StepUpOutcome) => {
      if (settled.current) return;
      settled.current = true;
      if (outcome !== "cancelled")
        void client.invalidateQueries({ queryKey: ["session"] });
      finish(outcome);
    },
    [client, finish],
  );
  useEffect(() => {
    dialog.current?.showModal();
    const channel = new BroadcastChannel(challenge.state);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (
        event.data === "done" ||
        event.data === "claim" ||
        event.data === "failed"
      )
        completed(event.data);
    };
    return () => {
      channel.close();
      popup.current?.close();
      popup.current = null;
    };
  }, [challenge.state, completed]);
  const cancelSignIn = useCallback(
    async (outcome: StepUpOutcome = "cancelled") => {
      if (cancelling.current || settled.current) return;
      cancelling.current = true;
      try {
        await request("/auth/step-up/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: challenge.state }),
        });
        completed(outcome);
      } catch {
        completed("failed");
      }
    },
    [challenge.state, completed],
  );
  useEffect(() => {
    if (!waiting) return;
    const interval = window.setInterval(() => {
      if (popup.current?.closed) void cancelSignIn();
    }, 500);
    return () => {
      window.clearInterval(interval);
    };
  }, [waiting, cancelSignIn]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="step-up-title"
      onCancel={(event) => {
        event.preventDefault();
        void cancelSignIn();
      }}
    >
      <h2 id="step-up-title">{t("stepUpTitle")}</h2>
      <p>{t("stepUpReason")}</p>
      <p>{challenge.description}</p>
      <button
        type="button"
        disabled={waiting}
        onClick={() => {
          const child = window.open(
            "about:blank",
            "_blank",
            "popup,width=540,height=680",
          );
          if (!child) {
            void cancelSignIn("failed");
            return;
          }
          child.opener = null;
          popup.current = child;
          child.location.replace(challenge.location);
          setWaiting(true);
        }}
      >
        {t("signIn")}
      </button>
      <button type="button" onClick={() => void cancelSignIn()}>
        {t("cancel")}
      </button>
      {waiting && <p role="status">{t("stepUpWaiting")}</p>}
    </dialog>
  );
}
