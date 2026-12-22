import { EmergencyReviews, type PostCommitReview } from "./EmergencyReview.js";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { DraftManagement } from "./ChangeSets.js";
import { draftChanged } from "./draft-events.js";
import { deploymentLink } from "./deployment-api.js";
import { Review } from "./DraftBar.js";
import { useText, type MessageId } from "./messages.js";
import { rulesLink } from "./rule-api.js";
import { isAccessFailure, request, sessionKey } from "./session.js";

type InboxRow =
  | {
      id: string;
      kind: "deploymentFailed";
      environmentId: string;
      environmentName: string;
      version: number;
    }
  | { id: string; kind: "newDrift"; environmentId: string; resourceId: string }
  | {
      id: string;
      kind: "expiryNotice";
      ruleId: string;
      expiryDate: string;
      notice: "upcoming" | "held";
      reason?: string;
    }
  | {
      id: string;
      kind: "approval" | "commit" | "proposalCommit";
      revision: number;
    }
  | { id: string; kind: "handover" }
  | {
      id: string;
      kind: "toolEscalated";
      producer: "inventoryAdopt" | "emergencyRevert";
    }
  | { id: string; kind: "postCommit"; review: PostCommitReview }
  | { id: string; kind: "rejection"; revision: number; reason: string }
  | {
      id: string;
      kind: "expiryCommit" | "expiryEscalated";
      canTakeOver: boolean;
      canDismiss: boolean;
    }
  | { id: string; kind: "inventoryAdopt"; canTakeOver: boolean };

const labels = {
  deploymentFailed: "inboxDeploymentFailed",
  newDrift: "inboxNewDrift",
  expiryNotice: "inboxExpiryNotice",
  handover: "inboxHandedOver",
  toolEscalated: "inboxToolEscalated",
  inventoryAdopt: "claimInventoryReview",
  proposalCommit: "retranslation",
  postCommit: "approveAfterwards",
  approval: "inboxApproval",
  commit: "inboxCommit",
  rejection: "inboxRejection",
  expiryCommit: "inboxExpiryCommit",
  expiryEscalated: "inboxExpiryEscalated",
} as const;
const heldReasons: Partial<Record<string, MessageId>> = {
  policyDenied: "heldPolicyDenied",
  closingToolPath: "heldClosingToolPath",
  unknownToolPath: "heldUnknownToolPath",
  missingToolPaths: "heldMissingToolPaths",
  missingTranslation: "heldMissingTranslation",
};

function HeldReason({ reason }: { reason: string | undefined }) {
  const t = useText();
  const id = reason === undefined ? undefined : heldReasons[reason];
  return id ? <p>{t(id)}</p> : null;
}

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
          setFailed(true);
          // Any other failure keeps the rows, because an open Review with a
          // typed comment hangs on them.
          if (error instanceof Error && isAccessFailure(error)) {
            setRows(undefined);
            void client.invalidateQueries({ queryKey: sessionKey });
          }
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

type ClaimRow = Extract<InboxRow, { canTakeOver: boolean }>;
function claimLabel(row: ClaimRow) {
  return row.kind === "inventoryAdopt"
    ? "claimInventoryReview"
    : "claimExpiryReview";
}
function Takeover({
  row,
  management,
  close,
}: {
  row: ClaimRow;
  management: DraftManagement;
  close: () => void;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const canDismiss = row.kind === "expiryEscalated" && row.canDismiss;
  const showDismiss = canDismiss && dismissing;
  useEffect(() => dialog.current?.showModal(), [showDismiss]);
  async function takeOver() {
    setBusy(true);
    try {
      const producer =
        row.kind === "inventoryAdopt" ? "inventory-adopt" : "rule-expiry";
      await request("/api/instance/" + producer + "/" + row.id + "/claim", {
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
  if (showDismiss) {
    return (
      <ToolDismiss
        id={row.id}
        action="dismiss-expiry"
        management={management}
        close={close}
      />
    );
  }
  return (
    <dialog ref={dialog} aria-labelledby="takeover-title" onCancel={close}>
      <h2 id="takeover-title">
        {t(canDismiss ? "inboxExpiryEscalated" : claimLabel(row))}
      </h2>
      <p>{t("inboxTakeoverDetails")}</p>
      {error && <p role="alert">{t("inboxClaimFailed")}</p>}
      <button className="basic-button" onClick={close}>
        {t("closeReview")}
      </button>{" "}
      {canDismiss && (
        <button
          className="basic-button"
          disabled={busy}
          onClick={() => {
            setDismissing(true);
          }}
        >
          {t("dismissToolSet")}
        </button>
      )}
      <button
        className="primary-button"
        disabled={busy}
        onClick={() => void takeOver()}
      >
        {t(claimLabel(row))}
      </button>
    </dialog>
  );
}

function ToolDismiss({
  id,
  action,
  management,
  close,
}: {
  id: string;
  action: "dismiss" | "dismiss-expiry";
  management: DraftManagement;
  close: () => void;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState("");
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} aria-labelledby="inbox-dismiss-title" onCancel={close}>
      <h2 id="inbox-dismiss-title">{t("dismissToolSet")}</h2>
      <p>{t("dismissSetDetails")}</p>
      {management.error && <p role="alert">{t("workspaceFailure")}</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void management
            .change("/" + id + "/" + action, "POST", { reason })
            .then((ok) => {
              if (ok) close();
            });
        }}
      >
        <label>
          {t("dismissSetReason")}
          <input
            required
            maxLength={2000}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </label>
        <button type="button" className="basic-button" onClick={close}>
          {t("closeReview")}
        </button>
        <button
          className="primary-button"
          disabled={!reason.trim() || management.busy || !management.list}
        >
          {t("dismissToolSet")}
        </button>
      </form>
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
    if (row.kind === "handover") {
      await management.select(row.id);
      return;
    }
    if (
      (row.kind === "commit" || row.kind === "rejection") &&
      !management.list?.sets.some((set) => set.id === row.id && set.current)
    ) {
      if (!(await management.select(row.id))) return;
    }
    setOpened(row);
  }
  const current = rows?.find(
    (row) => row.kind === opened?.kind && row.id === opened.id,
  );
  const shown = (rows ?? []).filter(
    (row) => !activeFilter || row.kind === activeFilter,
  );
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
      {failed && <p role="alert">{t("inboxUnavailable")}</p>}
      {!rows?.length ? (
        !failed && (
          <p role={rows ? undefined : "status"}>
            {t(rows ? "inboxEmpty" : "loading")}
          </p>
        )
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
            {shown
              .filter((row) => row.kind !== "postCommit")
              .map((row) =>
                row.kind === "deploymentFailed" ? (
                  <li key={row.id}>
                    <a href={deploymentLink(row.environmentId, row.version)}>
                      {t(labels[row.kind])} · {row.environmentName} · V
                      {row.version}
                    </a>
                  </li>
                ) : row.kind === "newDrift" ? (
                  <li key={row.id}>
                    <a href="#/deployments/drift">
                      {t(labels[row.kind])} · {row.resourceId}
                    </a>
                  </li>
                ) : row.kind === "expiryNotice" ? (
                  <li key={row.id} className="set-row">
                    <span>
                      {t(
                        row.notice === "held"
                          ? "inboxExpiryHeld"
                          : labels[row.kind],
                      )}{" "}
                      · {row.ruleId} ·{" "}
                      <time dateTime={row.expiryDate}>{row.expiryDate}</time>
                    </span>{" "}
                    <a href={rulesLink(row.ruleId)}>{t("inboxShowRules")}</a>
                    {row.notice === "held" && (
                      <HeldReason reason={row.reason} />
                    )}
                  </li>
                ) : (
                  <li key={row.kind + "/" + row.id} className="set-row">
                    <span>
                      {t(
                        row.kind === "toolEscalated"
                          ? row.producer === "inventoryAdopt"
                            ? "inboxEscalatedAdopt"
                            : "inboxEscalatedRevert"
                          : labels[row.kind],
                      )}{" "}
                      · {row.id.slice(0, 8)}
                    </span>{" "}
                    <button
                      className="basic-button"
                      disabled={
                        (row.kind === "commit" ||
                          row.kind === "rejection" ||
                          row.kind === "handover") &&
                        management.busy
                      }
                      onClick={() => void open(row)}
                    >
                      {t(
                        row.kind === "toolEscalated"
                          ? "dismissToolSet"
                          : "canTakeOver" in row
                            ? row.kind === "expiryEscalated" && row.canDismiss
                              ? "reviewDraft"
                              : claimLabel(row)
                            : row.kind === "handover"
                              ? "makeCurrent"
                              : "reviewDraft",
                      )}
                    </button>
                    {row.kind === "rejection" && <p>{row.reason}</p>}
                  </li>
                ),
              )}
          </ul>
          <EmergencyReviews
            entries={shown.flatMap((row) =>
              row.kind === "postCommit" ? [row.review] : [],
            )}
          />
        </>
      )}
      {opened?.kind === "toolEscalated" && (
        <ToolDismiss
          id={opened.id}
          action="dismiss"
          management={management}
          close={close}
        />
      )}
      {current &&
        current.kind !== "deploymentFailed" &&
        current.kind !== "newDrift" &&
        current.kind !== "expiryNotice" &&
        current.kind !== "toolEscalated" &&
        current.kind !== "postCommit" &&
        current.kind !== "handover" &&
        ("revision" in current ? (
          <Review
            key={current.id + "/" + String(current.revision)}
            set={{
              setId: current.id,
              revision: current.revision,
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
          <Takeover
            key={current.id}
            row={current}
            management={management}
            close={close}
          />
        ))}
    </section>
  );
}
