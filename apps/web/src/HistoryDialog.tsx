import { useEffect, useRef, useState } from "react";
import { useText, type MessageId } from "./messages.js";
import { draftChanged } from "./draft-events.js";

export interface HistoryTarget {
  action: "restore" | "revert";
  version: number;
}
export const historyReviewEvent = "nsgfw:history-review";
interface Proposal {
  head: number;
  edits: number;
  hasEdits?: boolean;
  zones: {
    id: string;
    name: string;
    subnet?: string;
    gateway?: boolean;
    conflict?: boolean;
    verb: "create" | "delete";
  }[];
}
const errors: Partial<Record<string, MessageId>> = {
  pastExpiry: "pastExpiry",
  missingSubnet: "historyMissingSubnet",
  candidateUnavailable: "candidateUnavailable",
  activeDraft: "historyActive",
  historyConflict: "historyConflict",
  headChanged: "commitStale",
  noChanges: "historyEmpty",
} as const;
export function HistoryDialog({
  target,
  close,
}: {
  target: HistoryTarget;
  close: () => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null);
  const [proposal, setProposal] = useState<Proposal>(),
    [zones, setZones] = useState<string[]>([]),
    [reason, setReason] = useState(""),
    [entity, setEntity] = useState(""),
    [busy, setBusy] = useState(false);
  const url = "/api/versions/" + String(target.version) + "/" + target.action;
  useEffect(() => {
    dialog.current?.showModal();
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          const error = (await response.json()) as {
            reason?: string;
            id?: string;
          };
          if (!controller.signal.aborted) {
            setReason(error.reason ?? "unknown");
            setEntity(error.id ?? "");
          }
        } else {
          const data = (await response.json()) as Proposal;
          if (!controller.signal.aborted) setProposal(data);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setReason("unknown");
      });
    return () => {
      controller.abort();
    };
  }, [url]);
  async function create() {
    if (!proposal || busy) return;
    setBusy(true);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ head: proposal.head, zoneIds: zones }),
      });
      if (!response.ok) {
        const error = (await response.json()) as {
          reason?: string;
          id?: string;
        };
        setReason(error.reason ?? "unknown");
        setEntity(error.id ?? "");
        return;
      }
      window.dispatchEvent(new Event(historyReviewEvent));
      window.dispatchEvent(new Event(draftChanged));
      close();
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
      aria-labelledby="history-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else close();
      }}
    >
      <h2 id="history-title">
        {t(target.action === "restore" ? "historyRestore" : "historyRevert", {
          version: target.version,
        })}
      </h2>
      {proposal && (
        <>
          <p>{t("historyBase", { version: proposal.head })}</p>
          {proposal.zones.map((z) => (
            <label key={z.id}>
              <span>
                <input
                  type="checkbox"
                  disabled={busy || z.conflict}
                  checked={zones.includes(z.id)}
                  onChange={(e) => {
                    setReason("");
                    setEntity("");
                    setZones(
                      e.target.checked
                        ? [...zones, z.id]
                        : zones.filter((id) => id !== z.id),
                    );
                  }}
                />{" "}
                {z.subnet === undefined
                  ? t(
                      z.verb === "create"
                        ? "historyAddByName"
                        : "historyRemoveByName",
                      { name: z.name },
                    )
                  : t(
                      z.verb === "create"
                        ? "historyOnboard"
                        : z.gateway
                          ? "historyRemoveGateway"
                          : "historyRemove",
                      {
                        name: z.name,
                        subnet: z.subnet,
                      },
                    )}
                {z.conflict && " " + t("historyConflict")}
              </span>
            </label>
          ))}
          {!(proposal.hasEdits ?? proposal.edits) && !proposal.zones.length && (
            <p>{t("historyEmpty")}</p>
          )}
        </>
      )}
      {reason && (
        <p role="alert">
          {t(errors[reason] ?? "versionFailure")} {entity}
        </p>
      )}
      <footer>
        <button className="basic-button" disabled={busy} onClick={close}>
          {t("cancel")}
        </button>
        <button
          className="basic-button"
          disabled={
            busy ||
            !!reason ||
            !proposal ||
            (!(proposal.hasEdits ?? proposal.edits) && !zones.length)
          }
          onClick={() => void create()}
        >
          {t("historyCreate")}
        </button>
      </footer>
    </dialog>
  );
}
