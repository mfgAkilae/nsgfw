import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { DraftManagement } from "./ChangeSets.js";
import { draftChanged } from "./draft-events.js";
import { Review } from "./DraftBar.js";
import { useText } from "./messages.js";
import { isAccessFailure, request, sessionKey } from "./session.js";

type InboxRow =
  | { id: string; kind: "approval" | "commit"; revision: number }
  | { id: string; kind: "rejection"; revision: number; reason: string }
  | {
      id: string;
      kind: "expiryCommit" | "expiryEscalated";
      canTakeOver: boolean;
    };

const labels = {
  approval: "inboxApproval",
  commit: "inboxCommit",
  rejection: "inboxRejection",
  expiryCommit: "inboxExpiryCommit",
  expiryEscalated: "inboxExpiryEscalated",
} as const;

export function useInbox(page: string) {
  const client = useQueryClient();
  const [rows, setRows] = useState<InboxRow[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active: AbortController | undefined;
    const load = () => {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      void request("/api/me/inbox", { signal: controller.signal })
        .then((response) => response.json() as Promise<InboxRow[]>)
        .then((entries) => {
          if (controller.signal.aborted) return;
          setRows(entries);
          setFailed(false);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setRows(undefined);
          setFailed(true);
          if (error instanceof Error && isAccessFailure(error))
            void client.invalidateQueries({ queryKey: sessionKey });
        });
    };
    load();
    window.addEventListener(draftChanged, load);
    const timer = window.setInterval(load, 5000);
    return () => {
      window.removeEventListener(draftChanged, load);
      window.clearInterval(timer);
      active?.abort();
    };
  }, [client, page]);
  return { rows, failed };
}

function Takeover({ id, close }: { id: string; close: () => void }) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => dialog.current?.showModal(), []);
  async function takeOver() {
    setBusy(true);
    try {
      await request("/api/instance/rule-expiry/" + id + "/claim", {
        method: "POST",
      });
      close();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      window.dispatchEvent(new Event(draftChanged));
    }
  }
  return (
    <dialog ref={dialog} aria-labelledby="takeover-title" onCancel={close}>
      <h2 id="takeover-title">{t("claimExpiryReview")}</h2>
      <p>{t("inboxTakeoverDetails")}</p>
      {error && <p role="alert">{t("inboxClaimFailed")}</p>}
      <button className="basic-button" onClick={close}>
        {t("closeReview")}
      </button>{" "}
      <button
        className="primary-button"
        disabled={busy}
        onClick={() => void takeOver()}
      >
        {t("claimExpiryReview")}
      </button>
    </dialog>
  );
}

export function Inbox({
  inbox: { rows, failed },
  management,
}: {
  inbox: ReturnType<typeof useInbox>;
  management: DraftManagement;
}) {
  const t = useText();
  const [opened, setOpened] = useState<InboxRow>();
  const [filter, setFilter] = useState<InboxRow["kind"]>();
  const kinds = [...new Set(rows?.map((row) => row.kind))];
  const activeFilter = filter && kinds.includes(filter) ? filter : undefined;
  function close() {
    setOpened(undefined);
  }
  async function open(row: InboxRow) {
    if (
      (row.kind === "commit" || row.kind === "rejection") &&
      !management.list?.sets.some((set) => set.id === row.id && set.current)
    ) {
      if (!(await management.select(row.id))) return;
    }
    setOpened(row);
  }
  const openedRejection =
    opened?.kind === "rejection"
      ? rows?.find(
          (row): row is Extract<InboxRow, { kind: "rejection" }> =>
            row.kind === "rejection" && row.id === opened.id,
        )
      : undefined;
  const draft =
    opened?.kind === "rejection"
      ? management.list?.sets.find((set) => set.id === opened.id)
      : undefined;
  return (
    <section aria-labelledby="inbox-heading">
      <h2 id="inbox-heading">{t("inboxWaiting")}</h2>
      {failed ? (
        <p role="alert">{t("inboxUnavailable")}</p>
      ) : !rows ? (
        <p role="status">{t("loading")}</p>
      ) : !rows.length ? (
        <p>{t("inboxEmpty")}</p>
      ) : (
        <>
          {kinds.length > 1 && (
            <div className="inbox-filters">
              {kinds.map((kind) => (
                <button
                  key={kind}
                  className="basic-button"
                  aria-pressed={activeFilter === kind}
                  onClick={() => {
                    setFilter(activeFilter === kind ? undefined : kind);
                  }}
                >
                  {t(labels[kind])}
                </button>
              ))}
            </div>
          )}
          <ul className="inbox-list">
            {rows
              .filter((row) => !activeFilter || row.kind === activeFilter)
              .map((row) => (
                <li key={row.id} className="set-row">
                  <span>
                    {t(labels[row.kind])} · {row.id.slice(0, 8)}
                  </span>{" "}
                  <button
                    className="basic-button"
                    disabled={
                      (row.kind === "commit" || row.kind === "rejection") &&
                      management.busy
                    }
                    onClick={() => void open(row)}
                  >
                    {t(
                      "canTakeOver" in row
                        ? "claimExpiryReview"
                        : "reviewDraft",
                    )}
                  </button>
                  {row.kind === "rejection" && <p>{row.reason}</p>}
                </li>
              ))}
          </ul>
        </>
      )}
      {rows &&
        opened &&
        (opened.kind !== "rejection" || openedRejection) &&
        ("revision" in opened ? (
          <Review
            set={{
              setId: opened.id,
              revision: openedRejection?.revision ?? opened.revision,
              owned: draft?.owned ?? false,
              ...(draft && {
                description: draft.description,
                ticket: draft.ticket,
              }),
              ...(openedRejection && {
                rejection: openedRejection.reason,
              }),
            }}
            close={close}
          />
        ) : (
          <Takeover id={opened.id} close={close} />
        ))}
    </section>
  );
}
