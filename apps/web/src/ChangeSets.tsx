import { useReviews } from "./ReviewDecision.js";
import { Inbox, type useInbox } from "./Inbox.js";
import { Review } from "./DraftBar.js";
import { useEffect, useState } from "react";
import { useText } from "./messages.js";
import { request } from "./session.js";
import { draftChanged, DraftWriteEvent } from "./draft-events.js";
import "./change-sets.css";

interface DraftEntry {
  id: string;
  ownerId: string;
  coeditors: string[];
  current: boolean;
  owned: boolean;
  baseVersion: number;
  editCount: number;
  authors: { id: string; edits: number }[];
  description: string;
  ticket: string;
}
interface List {
  token: string;
  sets: DraftEntry[];
}
export function useChangeSets(onSwitch: () => void) {
  const [list, setList] = useState<List | null>(null),
    [changing, setChanging] = useState(false),
    [refreshingAfterWrite, setRefreshingAfterWrite] = useState(false),
    [error, setError] = useState(false),
    [loadFailed, setLoadFailed] = useState(false);
  const busy = changing || refreshingAfterWrite;
  useEffect(() => {
    let controller: AbortController | undefined;
    let expectedFirstDraft: string | undefined;
    let previousId: string | null | undefined;
    let localFirstWrite = false;
    async function load() {
      controller?.abort();
      const active = new AbortController();
      controller = active;
      try {
        const result = await request("/api/change-sets", {
          signal: active.signal,
        });
        const data = (await result.json()) as List;
        if (!active.signal.aborted) {
          const currentId = data.sets.find((s) => s.current)?.id ?? null;
          // A co-editor can close the draft from another browser.
          // A first local write already updates the open editor. Where the server
          // returned its draft identity, suppress remounting only for that draft.
          if (
            previousId !== undefined &&
            previousId !== currentId &&
            !(
              previousId === null &&
              (expectedFirstDraft
                ? currentId === expectedFirstDraft
                : localFirstWrite)
            )
          )
            onSwitch();
          expectedFirstDraft = undefined;
          localFirstWrite = false;
          previousId = currentId;
          setList(data);
          setRefreshingAfterWrite(false);
          setLoadFailed(false);
        }
      } catch {
        if (!active.signal.aborted) setLoadFailed(true);
      }
    }
    const refresh = (event?: Event) => {
      // A local draft write can rotate the selection token before this load.
      if (event) setRefreshingAfterWrite(true);
      if (event instanceof DraftWriteEvent && previousId === null) {
        localFirstWrite = true;
        expectedFirstDraft = event.changeSetId ?? expectedFirstDraft;
      }
      void load();
    };
    refresh();
    const timer = setInterval(refresh, 5000);
    window.addEventListener(draftChanged, refresh);
    return () => {
      controller?.abort();
      clearInterval(timer);
      window.removeEventListener(draftChanged, refresh);
    };
  }, [onSwitch]);
  async function change(
    path: string,
    method: string,
    extra: Record<string, string> = {},
  ) {
    if (!list || busy) return false;
    setChanging(true);
    setError(false);
    try {
      await request("/api/change-sets" + path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: list.token, ...extra }),
      });
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      window.dispatchEvent(new Event(draftChanged));
      setChanging(false);
    }
  }
  return {
    list,
    busy,
    error: error || loadFailed,
    change,
    select: (id: string) =>
      change(
        id === "new" ? "" : "/" + id + "/current",
        id === "new" ? "POST" : "PUT",
      ),
  };
}
export type DraftManagement = ReturnType<typeof useChangeSets>;
function label(draft: DraftEntry) {
  return (
    draft.id.slice(0, 8) + (draft.description ? " · " + draft.description : "")
  );
}
export function DraftSwitcher({ management }: { management: DraftManagement }) {
  const t = useText(),
    { list, select, busy } = management;
  const current = list?.sets.find((s) => s.current);
  return (
    <select
      className="draft-switcher"
      aria-label={t("switchSet")}
      value={current?.id ?? ""}
      disabled={!list || busy}
      onChange={(e) => void select(e.target.value)}
    >
      {!current && (
        <option value="" disabled>
          {t("noSet")}
        </option>
      )}
      {list?.sets.map((s) => (
        <option key={s.id} value={s.id}>
          {label(s)} · {t("previewEdits", { count: s.editCount })}
        </option>
      ))}
      <option value="new">{t("newSet")}</option>
    </select>
  );
}
function Details({
  draft,
  management,
}: {
  draft: DraftEntry;
  management: DraftManagement;
}) {
  const t = useText(),
    { busy, change } = management;
  const [description, setDescription] = useState(draft.description),
    [ticket, setTicket] = useState(draft.ticket),
    [editor, setEditor] = useState("");
  const path = "/" + draft.id;
  return (
    <details className="set-details">
      <summary>{t("draftDetails")}</summary>
      {draft.authors.map((a) => (
        <p key={a.id}>
          {t("editAuthor")} · {a.id} · {t("previewEdits", { count: a.edits })}
        </p>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void change(path + "/details", "PUT", { description, ticket });
        }}
      >
        <label>
          {t("commitDescription")}
          <input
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
        <button
          className="basic-button"
          disabled={
            busy ||
            (ticket === draft.ticket && description === draft.description)
          }
        >
          {t("saveSetDetails")}
        </button>
      </form>
      {draft.owned && (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void change(
                path + "/co-editors/" + encodeURIComponent(editor.trim()),
                "PUT",
              ).then((ok) => {
                if (ok) setEditor("");
              });
            }}
          >
            <label>
              {t("coeditorId")}
              <input
                required
                value={editor}
                onChange={(e) => {
                  setEditor(e.target.value);
                }}
              />
            </label>
            <button className="basic-button" disabled={busy || !editor.trim()}>
              {t("addCoeditor")}
            </button>
          </form>
          {draft.coeditors.map((id) => (
            <p key={id}>
              {id}{" "}
              <button
                className="basic-button"
                disabled={busy}
                onClick={() =>
                  void change(
                    path + "/co-editors/" + encodeURIComponent(id),
                    "DELETE",
                  )
                }
              >
                {t("removeCoeditor")}
              </button>
            </p>
          ))}
        </>
      )}
    </details>
  );
}
export function ChangeSets({
  management,
  canEdit,
  inbox,
}: {
  inbox: ReturnType<typeof useInbox>;
  management: DraftManagement;
  canEdit: boolean;
}) {
  const t = useText(),
    { list, busy, select } = management;
  const { entries } = useReviews(),
    [reviewId, setReviewId] = useState<string>();
  const review = entries.find(
    (entry) => entry.id === reviewId && entry.canReview,
  );
  const [claimError, setClaimError] = useState(false);
  async function claim(id: string, kind?: "inventoryAdopt") {
    try {
      const response = await fetch(
        "/api/instance/" +
          (kind === "inventoryAdopt" ? "inventory-adopt" : "rule-expiry") +
          "/" +
          id +
          "/claim",
        { method: "POST" },
      );
      setClaimError(!response.ok);
      if (response.ok) window.dispatchEvent(new Event(draftChanged));
    } catch {
      setClaimError(true);
    }
  }
  const listed = entries.filter(
    (entry) => !inbox.rows?.some((row) => row.id === entry.id),
  );
  const states = new Map(entries.map((entry) => [entry.id, entry.state]));
  return (
    <section className="sheet sets-page">
      <Inbox inbox={inbox} management={management} />
      {listed.length > 0 && (
        <section>
          <h2>{t("reviewInbox")}</h2>
          {claimError && <p role="alert">{t("workspaceFailure")}</p>}
          {listed.map((entry) => (
            <p key={entry.id}>
              {entry.canClaim && (
                <button
                  className="basic-button"
                  disabled={
                    entry.claimKind === "inventoryAdopt" &&
                    entry.state !== "approved"
                  }
                  onClick={() => void claim(entry.id, entry.claimKind)}
                >
                  {t(
                    entry.claimKind === "inventoryAdopt"
                      ? "claimInventoryReview"
                      : "claimExpiryReview",
                  )}
                </button>
              )}
              {entry.retranslation && <strong>{t("retranslation")} · </strong>}
              {entry.id.slice(0, 8)} ·{" "}
              {t(
                entry.validationBlocked
                  ? "previewBlocked"
                  : entry.policyPending
                    ? "retranslationPolicyPending"
                    : entry.state === "approved"
                      ? "approvedReview"
                      : "submittedReview",
              )}{" "}
              {entry.canReview && (
                <button
                  className="basic-button"
                  onClick={() => {
                    setReviewId(entry.id);
                  }}
                >
                  {t("reviewDraft")}
                </button>
              )}
            </p>
          ))}
        </section>
      )}
      {review && (
        <Review
          key={review.id + ":" + String(review.revision)}
          set={{ setId: review.id, revision: review.revision, owned: false }}
          close={() => {
            setReviewId(undefined);
          }}
        />
      )}

      {canEdit && (
        <button
          className="primary-button"
          disabled={!list || busy}
          onClick={() => void select("new")}
        >
          {t("newSet")}
        </button>
      )}
      {!list ? (
        <p role="status">{t("loadingRules")}</p>
      ) : (
        <>
          {!list.sets.some((s) => s.current) && <p>{t("noSet")}</p>}
          {list.sets.map((s) => (
            <article className="set-row" key={s.id}>
              <h2 title={s.id}>{label(s)}</h2>
              <p>
                {s.current ? t("currentSet") + " · " : ""}
                {t(
                  states.get(s.id) === "approved"
                    ? "approvedReview"
                    : states.get(s.id) === "submitted"
                      ? "submittedReview"
                      : "openSet",
                )}{" "}
                · V{s.baseVersion} · {t("previewEdits", { count: s.editCount })}
              </p>
              <p>
                {t("setOwner")} · {s.ownerId}
              </p>
              {s.ticket && <p>{s.ticket}</p>}
              {s.coeditors.length > 0 && (
                <p>
                  {t("coeditors")} · {s.coeditors.join(", ")}
                </p>
              )}
              {canEdit &&
                (s.current ? (
                  <Details
                    key={s.description + "\n" + s.ticket}
                    draft={s}
                    management={management}
                  />
                ) : (
                  <button
                    className="basic-button"
                    disabled={busy}
                    onClick={() => void select(s.id)}
                  >
                    {t("makeCurrent")}
                  </button>
                ))}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
