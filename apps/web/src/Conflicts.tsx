import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { draftChanged } from "./draft-events.js";
import { useText } from "./messages.js";
import "./conflicts.css";

type Value = Record<string, unknown> | boolean | null;
type Position = {
  id: string;
  name: string;
  action: "allow" | "deny";
};
interface Conflict {
  id: string;
  kind: "rule" | "object" | "zone" | "position" | "setting" | "folder";
  entity_id: string;
  peer: string;
  base_version: number;
  theirs_version: number;
  committer: string;
  restricted?: ("base" | "theirs" | "ours")[];
  base: Value;
  theirs: Value;
  ours: Value;
  position: {
    rule: Position | null;
    peer: Position | null;
    above: { id: string; number: number; name: string }[];
    below: { id: string; number: number; name: string }[];
  } | null;
}
interface Report {
  setId: string;
  token: string;
  revision: number;
  conflicts: Conflict[];
}
const titles = {
  rule: "conflictRule",
  object: "conflictObject",
  zone: "conflictZone",
  setting: "spaceTitle",
  folder: "conflictFolder",
  position: "conflictPosition",
} as const;
type Choice = "ours" | "theirs" | "edit" | "above" | "below" | "confirm";
function Detail({
  report,
  item,
  reload,
  done,
}: {
  report: Report;
  item: Conflict;
  reload: () => void;
  done: () => void;
}) {
  const t = useText(),
    [choice, choose] = useState<Choice>(),
    [value, setValue] = useState(
      JSON.stringify(item.theirs ?? item.ours, null, 2),
    );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  async function apply() {
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(
        "/api/change-sets/current/conflicts/" + item.id,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: report.token,
            revision: report.revision,
            choice,
            ...(choice === "edit" && { value: JSON.parse(value) as unknown }),
          }),
        },
      );
      if (response.status === 409 || response.status === 404) {
        reload();
        return;
      }
      if (!response.ok) throw new Error("Resolution failed");
      done();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  function button(c: Choice, label: Parameters<typeof t>[0]) {
    return (
      <button
        type="button"
        className="basic-button"
        aria-pressed={choice === c}
        onClick={() => {
          choose(c);
          setError(false);
        }}
      >
        {t(label)}
      </button>
    );
  }
  const fields = Array.from(
    new Set(
      [item.base, item.theirs, item.ours].flatMap((v) =>
        v && typeof v === "object" ? Object.keys(v) : [],
      ),
    ),
  );
  function field(v: Value, k: string) {
    if (!v || typeof v !== "object" || !(k in v)) return t("absentValue");
    return typeof v[k] === "string" ? v[k] : JSON.stringify(v[k]);
  }
  const sides = [
    "base",
    "theirs",
    "ours",
    ...(choice === "ours" || choice === "theirs" ? [choice] : []),
  ] as const;
  return (
    <section>
      <h3>
        {t(titles[item.kind])} · {item.entity_id}
      </h3>
      {item.position ? (
        <>
          {item.position.rule && item.position.peer ? (
            <>
              {[true, false].map((above) => {
                const first = above ? item.position?.rule : item.position?.peer,
                  second = above ? item.position?.peer : item.position?.rule;
                return (
                  first &&
                  second && (
                    <div key={first.id}>
                      {button(
                        above ? "above" : "below",
                        above ? "placeAbove" : "placeBelow",
                      )}{" "}
                      {t("positionEffect", {
                        first: first.name,
                        second: second.name,
                        action: first.action,
                      })}
                      <ol>
                        {item.position?.[above ? "above" : "below"].map((r) => (
                          <li key={r.id} value={r.number}>
                            {r.name}
                          </li>
                        ))}
                      </ol>
                    </div>
                  )
                );
              })}
            </>
          ) : (
            <>
              <p>{t("missingPositionPeer")}</p>
              {button("confirm", "acceptPosition")}
            </>
          )}
        </>
      ) : (
        <>
          <div className="conflict-values">
            <table>
              <thead>
                <tr>
                  <th></th>
                  <th>
                    {t("conflictBase")} · V{item.base_version}
                  </th>
                  <th>
                    {t("conflictTheirs")} · V{item.theirs_version} ·{" "}
                    {item.committer}
                  </th>
                  <th>{t("conflictOurs")}</th>
                  {choice && choice !== "edit" && (
                    <th>{t("conflictResult")}</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {item.restricted?.length && (
                  <tr>
                    <th></th>
                    {sides.map((side, i) => (
                      <td key={i}>
                        {item.restricted?.includes(side)
                          ? t("restrictedConflictValue")
                          : ""}
                      </td>
                    ))}
                  </tr>
                )}
                {fields.map((k) => (
                  <tr key={k}>
                    <th scope="row">{k}</th>
                    {sides.map((side, i) => (
                      <td
                        key={i}
                        className={
                          i > 0 && field(item[side], k) !== field(item.base, k)
                            ? "changed"
                            : undefined
                        }
                      >
                        {item.restricted?.includes(side)
                          ? t("restrictedConflictValue")
                          : field(item[side], k)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="conflict-choices">
            {button("theirs", "takeTheirs")}
            {button("ours", "keepOurs")}
            {item.kind !== "zone" &&
              item.kind !== "setting" &&
              item.kind !== "folder" &&
              button("edit", "reapply")}
          </p>
          {choice === "edit" && (
            <label>
              {t("conflictResult")}
              <textarea
                rows={12}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                }}
              />
            </label>
          )}
        </>
      )}
      {error && <p role="alert">{t("resolutionError")}</p>}
      <button
        type="button"
        className="primary-button"
        disabled={!choice || busy}
        onClick={() => void apply()}
      >
        {t("applyChoice")}
      </button>
    </section>
  );
}
export function Conflicts({
  close,
  updated,
}: {
  close: () => void;
  updated: () => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null),
    [selected, select] = useState<string>(),
    [stale, setStale] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const query = useQuery({
    queryKey: ["current-rebase-conflicts"],
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/change-sets/current/conflicts", {
        signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Conflicts unavailable");
      return response.json() as Promise<Report | null>;
    },
  });
  const report = query.data,
    item =
      report?.conflicts.find((c) => c.id === selected) ?? report?.conflicts[0];
  return (
    <dialog
      className="preview-review conflict-screen"
      aria-labelledby="conflict-title"
      ref={dialog}
      onCancel={close}
    >
      <header>
        <h2 id="conflict-title">{t("resolveConflicts")}</h2>
        <button className="basic-button" onClick={close}>
          {t("close")}
        </button>
      </header>
      {stale && <p role="alert">{t("conflictRefresh")}</p>}
      {query.isPending ? (
        <p role="status">{t("loading")}</p>
      ) : query.isError ? (
        <p role="alert">{t("workspaceFailure")}</p>
      ) : report && item ? (
        <div className="conflict-layout">
          <nav aria-label={t("conflictList")}>
            {report.conflicts.map((c) => (
              <button
                className="basic-button"
                key={c.id}
                aria-pressed={item.id === c.id}
                onClick={() => {
                  select(c.id);
                }}
              >
                {t(titles[c.kind])} · {c.entity_id}
                {c.peer && " / " + c.peer}
              </button>
            ))}
          </nav>
          <Detail
            key={item.id + String(report.revision)}
            report={report}
            item={item}
            reload={() => {
              setStale(true);
              void query.refetch();
            }}
            done={() => {
              setStale(false);
              window.dispatchEvent(new Event(draftChanged));
              updated();
              if (report.conflicts.length === 1) close();
              else void query.refetch();
            }}
          />
          <aside>{t("newPreviewAfterResolution")}</aside>
        </div>
      ) : (
        <p>{t("conflictsAfterRebase", { count: 0 })}</p>
      )}
    </dialog>
  );
}
