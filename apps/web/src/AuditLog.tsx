import { useEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import type { AuditEntry } from "@nsgfw/model";
import { useQueryClient } from "@tanstack/react-query";
import { request, isAccessFailure } from "./session.js";
import { useText } from "./messages.js";
import "./audit.css";
import { AuditChain } from "./AuditChain.js";

interface History {
  entries: AuditEntry[];
  counts: { kind: string; count: number }[];
  next: string | null;
}
const empty = { q: "", scope: "", from: "", to: "" };
export function AuditLog({ showChain = true }: { showChain?: boolean }) {
  const client = useQueryClient();
  const t = useText(),
    intl = useIntl();
  const [draft, setDraft] = useState(empty),
    [filters, setFilters] = useState(empty);
  const [kind, setKind] = useState(""),
    [page, setPage] = useState("");
  const [history, setHistory] = useState<History>(),
    [busy, setBusy] = useState(true);
  const [error, setError] = useState(false),
    [rangeError, setRangeError] = useState(false);
  const [entry, setEntry] = useState<AuditEntry>(),
    dialog = useRef<HTMLDialogElement>(null);
  function label(id: string) {
    return intl.formatMessage({ id: "audit_" + id, defaultMessage: id });
  }
  useEffect(() => {
    const controller = new AbortController();
    const search = new URLSearchParams();
    if (kind) search.set("kind", kind);
    for (const [k, v] of Object.entries(filters))
      if (v)
        search.set(
          k,
          k === "from" || k === "to" ? new Date(v).toISOString() : v,
        );
    if (page) search.set("before", page);
    setBusy(true);
    setError(false);
    if (!page) setHistory(undefined);
    void request("/api/audit-log?" + search.toString(), {
      signal: controller.signal,
    })
      .then((r) => r.json() as Promise<History>)
      .then((data) => {
        if (!controller.signal.aborted)
          setHistory((prev) =>
            page && prev
              ? { ...data, entries: [...prev.entries, ...data.entries] }
              : data,
          );
      })
      .catch(async (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof Error && isAccessFailure(error)) {
          setEntry(undefined);
          setHistory(undefined);
          await client.invalidateQueries({ queryKey: ["session"] });
        }
        setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => {
      controller.abort();
    };
  }, [client, filters, kind, page]);
  useEffect(() => {
    if (entry) dialog.current?.showModal();
  }, [entry]);
  return (
    <section className="sheet audit-log" aria-label={t("auditLog")}>
      <h2>{t("auditLog")}</h2>
      {showChain && <AuditChain />}
      <form
        className="audit-filters"
        onSubmit={(e) => {
          e.preventDefault();
          const bad = !!(draft.to && draft.from && draft.from > draft.to);
          setRangeError(bad);
          if (!bad) {
            setPage("");
            setFilters({ ...draft });
          }
        }}
      >
        {(
          [
            ["q", "auditSearch"],
            ["scope", "auditScope"],
            ["from", "auditFrom"],
            ["to", "auditTo"],
          ] as const
        ).map(([field, title]) => (
          <label key={field}>
            {t(title)}
            <input
              type={
                field === "from" || field === "to"
                  ? "datetime-local"
                  : field === "q"
                    ? "search"
                    : "text"
              }
              value={draft[field]}
              list={field === "scope" ? "audit-scopes" : undefined}
              onChange={(e) => {
                setDraft({ ...draft, [field]: e.target.value });
              }}
            />
          </label>
        ))}
        <datalist id="audit-scopes">
          {[...new Set(history?.entries.flatMap((e) => e.scopes))]
            .sort()
            .map((s) => (
              <option key={s} value={s} />
            ))}
        </datalist>
        <button>{t("auditApply")}</button>
        <button
          type="button"
          onClick={() => {
            setRangeError(false);
            setKind("");
            setPage("");
            setDraft(empty);
            setFilters({ ...empty });
          }}
        >
          {t("auditReset")}
        </button>
      </form>
      {rangeError && <p role="alert">{t("auditBadRange")}</p>}
      {history && (
        <div role="group" aria-label={t("auditKinds")} className="audit-kinds">
          <button
            aria-pressed={!kind}
            onClick={() => {
              setKind("");
              setPage("");
            }}
          >
            {t("auditAll")} ({history.counts.reduce((n, k) => n + k.count, 0)})
          </button>
          {history.counts.map((k) => (
            <button
              key={k.kind}
              aria-pressed={k.kind === kind}
              onClick={() => {
                setKind(k.kind);
                setPage("");
              }}
            >
              {label(k.kind)} ({k.count})
            </button>
          ))}
        </div>
      )}
      {busy && <p role="status">{t("loading")}</p>}
      {error && <p role="alert">{t("auditError")}</p>}
      {history &&
        (history.entries.length ? (
          <div className="audit-table">
            <table>
              <thead>
                <tr>
                  {(
                    [
                      "auditTime",
                      "auditWho",
                      "auditWhat",
                      "auditScopes",
                      "auditResult",
                    ] as const
                  ).map((k) => (
                    <th key={k}>{t(k)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {history.entries.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <time dateTime={e.timestamp}>
                        {intl.formatDate(new Date(e.timestamp), {
                          dateStyle: "short",
                          timeStyle: "medium",
                        })}
                      </time>
                    </td>
                    <td>{e.actor}</td>
                    <td>
                      <button
                        onClick={() => {
                          setEntry(e);
                        }}
                      >
                        {label(e.action)}
                      </button>
                      <small>{e.subject}</small>
                    </td>
                    <td>{e.scopes.join(", ")}</td>
                    <td>{e.result}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>{t("auditEmpty")}</p>
        ))}
      {history?.next && (
        <button
          disabled={busy}
          onClick={() => {
            if (history.next) setPage(history.next);
          }}
        >
          {t("auditMore")}
        </button>
      )}
      <dialog
        className="audit-detail"
        ref={dialog}
        aria-label={t("auditDetails")}
        onClose={() => {
          setEntry(undefined);
        }}
      >
        {entry && (
          <>
            <h2>{label(entry.action)}</h2>
            <p>{entry.subject}</p>
            <dl>
              {[
                [t("auditWho"), entry.actor + " · " + entry.actorId],
                [t("auditTime"), entry.timestamp],
                [t("auditScope"), entry.scopes.join(", ")],
                [t("auditResult"), entry.result],
                [t("auditReason"), entry.reason],
                ["Ticket", entry.ticket],
                [t("auditHash"), entry.hash],
                [t("auditPrevious"), entry.previousHash ?? t("auditGenesis")],
              ].map(
                ([name, value]) =>
                  value && (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>{value}</dd>
                    </div>
                  ),
              )}
            </dl>
            <details>
              <summary>{t("auditJson")}</summary>
              <pre>{JSON.stringify(entry, null, 2)}</pre>
            </details>
            <button onClick={() => dialog.current?.close()}>
              {t("auditClose")}
            </button>
          </>
        )}
      </dialog>
    </section>
  );
}
