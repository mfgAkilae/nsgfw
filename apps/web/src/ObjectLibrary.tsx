import { hashKey, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useText } from "./Console.js";
import { ObjectEditor, blankObject, type ObjectDraft } from "./ObjectEditor.js";
import { objectDetail, matchesObject } from "./object-api.js";
import { readWorkspace, type RuleWorkspace } from "./rule-api.js";
import { isAccessFailure, sessionKey } from "./session.js";
import "./rules.css";

export function ObjectLibrary({ readOnly }: { readOnly: boolean }) {
  const client = useQueryClient();
  const t = useText(),
    [data, setData] = useState<RuleWorkspace>(),
    [error, setError] = useState(false);
  // The editor writes with the workspace its Object came from. Handing it a
  // newer token would overwrite another person's edit of that Object.
  const [editing, setEditing] = useState<{
      draft: ObjectDraft;
      data: RuleWorkspace;
    } | null>(null),
    [search, setSearch] = useState("");
  const reading = useRef<AbortController>(undefined);
  const load = useCallback(async () => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    try {
      const next = await readWorkspace(controller.signal);
      if (controller.signal.aborted) return;
      setData(next);
      setError(false);
      return next;
    } catch (error) {
      if (controller.signal.aborted) return;
      setError(true);
      if (error instanceof Error && isAccessFailure(error)) {
        setData(undefined);
        setEditing(null);
        void client.invalidateQueries({ queryKey: sessionKey });
      }
    }
  }, [client]);
  useEffect(() => {
    void load();
    return () => {
      reading.current?.abort();
    };
  }, [load]);
  const failure = error && (
    <p role="alert">
      {t("workspaceFailure")}{" "}
      <button onClick={() => void load()}>{t("retry")}</button>
    </p>
  );
  if (!data) return failure || <p role="status">{t("loading")}</p>;
  const edit = (draft: ObjectDraft) => {
    setEditing({ draft, data });
  };
  const zoneNames = new Map(data.zoneNames.map((z) => [z.id, z.name]));
  const prefixes = new Map(
    data.zones.map((z) => [z.id, z.prefixes.join(", ")]),
  );
  const objects = new Map(data.objects.map((o) => [o.id, o]));
  const uses = new Map<string, number>();
  for (const r of data.rules) {
    const pending = [...r.source, ...r.destination, ...r.service],
      seen = new Set<string>();
    while (pending.length) {
      const id = pending.pop();
      if (id === undefined) break;
      if (seen.has(id)) continue;
      seen.add(id);
      uses.set(id, (uses.get(id) ?? 0) + 1);
      const obj = objects.get(id);
      if (obj && "members" in obj) pending.push(...obj.members);
    }
  }
  const storedTags = new Set(
    data.objects.flatMap((o) => (o.kind === "serviceTag" ? [o.tag] : [])),
  );
  const rows = [
    ...data.objects.map((o) => ({
      id: o.id,
      name: o.name,
      kind: t(o.kind),
      matches: matchesObject(o, search.trim().toLowerCase()),
      detail:
        "members" in o
          ? o.members
              .map((id) => objects.get(id)?.name ?? zoneNames.get(id) ?? id)
              .join(", ")
          : objectDetail(o),
      open: () => {
        edit({ creating: false, object: o });
      },
    })),
    ...data.zoneNames.map((z) => ({
      id: z.id,
      name: z.name,
      kind: "Zone",
      detail: prefixes.get(z.id) ?? "",
      open: undefined,
    })),
    ...data.serviceTags
      .filter((tag) => !storedTags.has(tag))
      .map((tag) => ({
        id: "",
        name: tag,
        kind: t("serviceTag"),
        detail: "",
        open: () => {
          edit({
            creating: true,
            object: {
              kind: "serviceTag",
              id: crypto.randomUUID(),
              name: tag,
              tag,
            },
          });
        },
      })),
  ].filter(
    (o) =>
      ("matches" in o && o.matches) ||
      (o.name + " " + o.detail + " " + o.kind)
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  return (
    <section className="sheet">
      {failure}
      <div className="rules-toolbar">
        {!readOnly && (
          <button
            className="primary-button"
            onClick={() => {
              edit({ creating: true, object: blankObject("ip") });
            }}
          >
            {t("newObject")}
          </button>
        )}
        <input
          type="search"
          placeholder={t("objectSearch")}
          aria-label={t("objectSearch")}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
      </div>
      <table className="object-table">
        <thead>
          <tr>
            {(["name", "objectKind", "definition", "rules"] as const).map(
              (k) => (
                <th key={k}>{t(k)}</th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id || "catalog:" + r.name}>
              <td>
                {r.open && !readOnly ? (
                  <button className="basic-button" onClick={r.open}>
                    {r.name}
                  </button>
                ) : (
                  r.name
                )}
              </td>
              <td>{r.kind}</td>
              <td>{r.detail}</td>
              <td>{uses.get(r.id) ?? t("unused")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <p className="rules-toolbar">{t("noObjects")}</p>}
      {!readOnly && editing && (
        <ObjectEditor
          data={editing.data}
          draft={editing.draft}
          onClose={() => {
            setEditing(null);
            void load();
          }}
          onSave={(next) => {
            reading.current?.abort();
            setData(next);
            setError(false);
            setEditing(null);
          }}
          onReload={async () => {
            const next = await load();
            if (!next) return "workspaceFailure";
            const { creating, object } = editing.draft;
            const current = next.objects.find((o) => o.id === object.id);
            // The answer of a save and a read order the keys of an Object
            // differently, so compare a form that sorts them.
            if (creating ? current : hashKey([current]) !== hashKey([object]))
              return "objectChanged";
            setEditing({ draft: editing.draft, data: next });
          }}
        />
      )}
    </section>
  );
}
