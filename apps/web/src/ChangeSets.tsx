import { useReviews } from "./ReviewDecision.js";
import { Inbox, type useInbox } from "./Inbox.js";
import { Review } from "./DraftBar.js";
import type { DirectoryPrincipal } from "@nsgfw/model/access";
import { useEffect, useRef, useState } from "react";
import { useText } from "./messages.js";
import { request } from "./session.js";
import {
  draftChanged,
  DraftClosedEvent,
  DraftWriteEvent,
} from "./draft-events.js";
import "./change-sets.css";

const states = [
  "draft",
  "submitted",
  "approved",
  "rejected",
  "conflict",
  "committed",
  "discarded",
] as const;
type SetState = (typeof states)[number];
type Filter = "yours" | "all" | "tool" | SetState;
interface DraftEntry {
  state: SetState;
  yours: boolean;
  selectable?: boolean;
  tool: string | null;
  takeOver: "managed" | "expiry" | null;
  canDismiss: boolean;
  canHandOver: boolean;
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
  all?: DraftEntry[];
}
export function useChangeSets(
  onSwitch: () => void,
  all = false,
  enabled = true,
) {
  const [list, setList] = useState<List | null>(null),
    [changing, setChanging] = useState(false),
    [refreshingAfterWrite, setRefreshingAfterWrite] = useState(false),
    [error, setError] = useState(false),
    [loadFailed, setLoadFailed] = useState(false);
  const busy = changing || refreshingAfterWrite;
  useEffect(() => {
    if (!enabled) return;
    let controller: AbortController | undefined;
    let expectedFirstDraft: string | undefined;
    let previousId: string | null | undefined;
    let localFirstWrite = false;
    async function load() {
      controller?.abort();
      const active = new AbortController();
      controller = active;
      try {
        const result = await request(
          "/api/change-sets" + (all ? "?all=true" : ""),
          {
            signal: active.signal,
          },
        );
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
      // The closing view already remounted. A second remount would drop
      // whatever the user opened since, such as a Restore dialog.
      if (event instanceof DraftClosedEvent && previousId === event.changeSetId)
        previousId = null;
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
  }, [onSwitch, all, enabled]);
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
        <option
          key={s.id}
          value={s.id}
          disabled={s.selectable === false && !s.current}
        >
          {label(s)} · {t("previewEdits", { count: s.editCount })}
        </option>
      ))}
      <option value="new">{t("newSet")}</option>
    </select>
  );
}
function Handover({
  draft,
  management,
}: {
  draft: DraftEntry;
  management: DraftManagement;
}) {
  const t = useText();
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<DirectoryPrincipal[]>([]);
  const [recipient, setRecipient] = useState("");
  const [failed, setFailed] = useState(false);
  async function findPeople() {
    setRecipient("");
    setPeople([]);
    setFailed(false);
    try {
      const result = await request(
        "/api/change-sets/people?" +
          new URLSearchParams({ q: query.trim() }).toString(),
        {},
      );
      setPeople((await result.json()) as DirectoryPrincipal[]);
    } catch {
      setFailed(true);
    }
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void findPeople();
      }}
    >
      <label>
        {t("personSearch")}
        <input
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPeople([]);
            setRecipient("");
          }}
        />
      </label>
      <button
        className="basic-button"
        disabled={query.trim().length < 2 || management.busy}
      >
        {t("findSetPeople")}
      </button>
      {failed && <p role="alert">{t("accessLookupFailed")}</p>}
      {people.length > 0 && (
        <>
          <select
            aria-label={t("setOwner")}
            value={recipient}
            onChange={(event) => {
              setRecipient(event.target.value);
            }}
          >
            <option value="">{t("setOwner")}</option>
            {people
              .filter((person) => person.id !== draft.ownerId)
              .map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="basic-button"
            disabled={!recipient || management.busy}
            onClick={() =>
              void management.change("/" + draft.id + "/owner", "PUT", {
                editor: recipient,
                expectedOwner: draft.ownerId,
              })
            }
          >
            {t("handOverSet")}
          </button>
        </>
      )}
    </form>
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
      {draft.canHandOver && <Handover draft={draft} management={management} />}
      {draft.owned && draft.current && (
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
function RowTakeover({
  close,
  confirm,
  busy,
  failed,
}: {
  close: () => void;
  confirm: () => void;
  busy: boolean;
  failed: boolean;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} aria-labelledby="row-takeover-title" onCancel={close}>
      <h2 id="row-takeover-title">{t("takeOverSet")}</h2>
      <p>{t("inboxTakeoverDetails")}</p>
      {failed && <p role="alert">{t("inboxClaimFailed")}</p>}
      <button className="basic-button" disabled={busy} onClick={close}>
        {t("closeReview")}
      </button>
      <button className="primary-button" disabled={busy} onClick={confirm}>
        {t("takeOverSet")}
      </button>
    </dialog>
  );
}

const ignoreSwitch = () => undefined;

export function ChangeSets({
  management,
  canEdit,
  inbox,
  showAll,
}: {
  inbox: ReturnType<typeof useInbox>;
  management: DraftManagement;
  canEdit: boolean;
  showAll: boolean;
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
      return response.ok;
    } catch {
      setClaimError(true);
      return false;
    }
  }
  const listed = entries.filter(
    (entry) => !inbox.rows?.some((row) => row.id === entry.id),
  );
  const allManagement = useChangeSets(ignoreSwitch, true, showAll);
  const [filter, setFilter] = useState<Filter>("yours");
  const [search, setSearch] = useState("");
  const [takeover, setTakeover] = useState<DraftEntry>();
  const [takingOver, setTakingOver] = useState(false);
  const [dismissal, setDismissal] = useState<{ id: string; reason: string }>();
  const filters: Filter[] = ["yours", "all", ...states, "tool"];
  const all = allManagement.list?.all ?? [];
  const matches = (row: DraftEntry, value: Filter) =>
    value === "all" ||
    (value === "yours"
      ? row.yours
      : value === "tool"
        ? Boolean(row.tool)
        : row.state === value);
  const labels = {
    yours: "setFilterYours",
    all: "setFilterAll",
    tool: "setFilterTool",
    draft: "openSet",
    rejected: "setRejected",
    conflict: "setConflict",
    discarded: "setDiscarded",
    committed: "setCommitted",
    submitted: "submittedReview",
    approved: "approvedReview",
  } as const;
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

      {takeover && (
        <RowTakeover
          close={() => {
            setTakeover(undefined);
          }}
          busy={takingOver}
          failed={claimError || allManagement.error}
          confirm={() => {
            setTakingOver(true);
            const action =
              takeover.takeOver === "expiry" ? "take-over-expiry" : "take-over";
            const pending = allManagement.change(
              "/" + takeover.id + "/" + action,
              "POST",
            );
            void pending.then((ok) => {
              setTakingOver(false);
              if (ok) setTakeover(undefined);
            });
          }}
        />
      )}
      {showAll && canEdit && (
        <button
          className="primary-button"
          disabled={!list || busy}
          onClick={() => void select("new")}
        >
          {t("newSet")}
        </button>
      )}
      {showAll &&
        (!list ? (
          <p role="status">{t("loadingRules")}</p>
        ) : (
          <>
            {!list.sets.some((s) => s.current) && <p>{t("noSet")}</p>}
            <h2>{t("allChangeSets")}</h2>
            {allManagement.error && <p role="alert">{t("workspaceFailure")}</p>}
            <label>
              {t("findChangeSets")}
              <input
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                }}
              />
            </label>
            <div>
              {filters.map((value) => (
                <button
                  className="basic-button"
                  key={value}
                  aria-pressed={filter === value}
                  onClick={() => {
                    setFilter(value);
                  }}
                >
                  {t(labels[value])} (
                  {all.filter((row) => matches(row, value)).length})
                </button>
              ))}
            </div>
            {all
              .filter(
                (s) =>
                  matches(s, filter) &&
                  [
                    s.id,
                    s.description,
                    s.ticket,
                    s.ownerId,
                    ...s.coeditors,
                    ...s.authors.map((a) => a.id),
                  ].some((field) =>
                    field.toLowerCase().includes(search.trim().toLowerCase()),
                  ),
              )
              .map((s) => (
                <article className="set-row" key={s.id}>
                  <h2 title={s.id}>{label(s)}</h2>
                  <p>
                    {s.current ? t("currentSet") + " · " : ""}
                    {t(labels[s.state])} · V{s.baseVersion} ·{" "}
                    {t("previewEdits", { count: s.editCount })}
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
                  {s.tool && (
                    <p>
                      {t("setFilterTool")} · {s.tool}
                    </p>
                  )}
                  {s.takeOver && (
                    <button
                      className="basic-button"
                      onClick={() => {
                        setClaimError(false);
                        setTakeover(s);
                      }}
                    >
                      {t("takeOverSet")}
                    </button>
                  )}
                  {s.canDismiss && (
                    <button
                      className="basic-button"
                      onClick={() => {
                        setDismissal({ id: s.id, reason: "" });
                      }}
                    >
                      {t("dismissToolSet")}
                    </button>
                  )}
                  {s.canDismiss && dismissal?.id === s.id && (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        void allManagement
                          .change(
                            "/" +
                              s.id +
                              (s.takeOver === "expiry"
                                ? "/dismiss-expiry"
                                : "/dismiss"),
                            "POST",
                            { reason: dismissal.reason },
                          )
                          .then((ok) => {
                            if (ok) setDismissal(undefined);
                          });
                      }}
                    >
                      <p>{t("dismissSetDetails")}</p>
                      <label>
                        {t("dismissSetReason")}
                        <input
                          required
                          maxLength={2000}
                          value={dismissal.reason}
                          onChange={(event) => {
                            setDismissal({
                              id: s.id,
                              reason: event.target.value,
                            });
                          }}
                        />
                      </label>
                      <button
                        className="basic-button"
                        disabled={
                          !dismissal.reason.trim() || allManagement.busy
                        }
                      >
                        {t("dismissToolSet")}
                      </button>
                    </form>
                  )}
                  {canEdit && s.selectable && (
                    <Details
                      key={s.description + "\n" + s.ticket}
                      draft={s}
                      management={allManagement}
                    />
                  )}
                  {s.canHandOver && !s.selectable && (
                    <Handover draft={s} management={allManagement} />
                  )}
                  {canEdit && s.selectable && !s.current && (
                    <button
                      className="basic-button"
                      disabled={busy}
                      onClick={() => void select(s.id)}
                    >
                      {t("makeCurrent")}
                    </button>
                  )}
                </article>
              ))}
          </>
        ))}
    </section>
  );
}
