import { useEffect, useState } from "react";
import { useText } from "./Console.js";
import { ObjectEditor, blankObject, type ObjectDraft } from "./ObjectEditor.js";
import { objectDetail, matchesObject } from "./object-api.js";
import { readWorkspace, type RuleWorkspace } from "./rule-api.js";
import "./rules.css";

export function ObjectLibrary({ readOnly }: { readOnly: boolean }) {
  const t = useText(),
    [data, setData] = useState<RuleWorkspace>(),
    [error, setError] = useState(false),
    [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<ObjectDraft | null>(null),
    [search, setSearch] = useState("");
  useEffect(() => {
    const ac = new AbortController();
    readWorkspace(ac.signal)
      .then((next) => {
        if (!ac.signal.aborted) {
          setData(next);
          setError(false);
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) setError(true);
      });
    return () => {
      ac.abort();
    };
  }, [retry]);
  if (error)
    return (
      <p role="alert">
        {t("workspaceFailure")}{" "}
        <button
          onClick={() => {
            setRetry((n) => n + 1);
          }}
        >
          {t("retry")}
        </button>
      </p>
    );
  if (!data) return <p role="status">{t("loading")}</p>;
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
              .map(
                (id) =>
                  objects.get(id)?.name ??
                  data.zoneNames.find((z) => z.id === id)?.name ??
                  id,
              )
              .join(", ")
          : objectDetail(o),
      open: () => {
        setDraft({ creating: false, object: o });
      },
    })),
    ...data.zoneNames.map((z) => ({
      id: z.id,
      name: z.name,
      kind: "Zone",
      detail: data.zones.find(detail => detail.id === z.id)?.prefixes.join(", ") ?? "",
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
          setDraft({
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
      <div className="rules-toolbar">
        {!readOnly && (
          <button
            className="primary-button"
            onClick={() => {
              setDraft({ creating: true, object: blankObject("ip") });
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
      {!readOnly && draft && (
        <ObjectEditor
          data={data}
          draft={draft}
          onClose={() => {
            setDraft(null);
          }}
          onSave={(next) => {
            setData(next);
            setDraft(null);
          }}
        />
      )}
    </section>
  );
}
