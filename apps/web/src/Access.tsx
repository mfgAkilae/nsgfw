import { useEffect, useState, useMemo, useCallback } from "react";
import {
  accessRoles,
  scopePath,
  type ScopeNode,
  type Assignment,
  type PrincipalKind,
  type AccessRole,
  type DirectoryPrincipal,
} from "@nsgfw/model/access";
import { LockClosed16Regular } from "@fluentui/react-icons";
import {
  StepUpDialog,
  type StepUpOutcome,
  type StepUpChallenge,
} from "./StepUpDialog.js";
import { request } from "./session.js";
import { useText } from "./messages.js";
import { roleLabel } from "./access-messages.js";
import "./access.css";
type Level = "none" | "approver" | "four-eyes";
type Node = ScopeNode & {
  manageable: boolean;
  approvalLevel: Level | null;
  effectiveApprovalLevel: Level;
};
type Tree = { nodes: Node[]; assignments: Assignment[] };
export function Access({ fresh }: { fresh: boolean }) {
  const t = useText();
  const [challenge, setChallenge] = useState<StepUpChallenge>();
  const [signInError, setSignInError] = useState<
    "stepUpFailed" | "stepUpClaimFailed"
  >();
  const [data, setData] = useState<Tree>(),
    [revision, setRevision] = useState(0),
    [selected, setSelected] = useState("instance"),
    [opened, setOpened] = useState(new Set(["instance"])),
    [query, setQuery] = useState(""),
    [error, setError] = useState(false),
    [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<PrincipalKind>("user"),
    [id, setId] = useState(""),
    [name, setName] = useState(""),
    [role, setRole] = useState<AccessRole>("viewer"),
    [results, setResults] = useState<DirectoryPrincipal[]>([]),
    [lookupFailed, setLookupFailed] = useState(false);
  const finishStepUp = useCallback((outcome: StepUpOutcome) => {
    setChallenge(undefined);
    if (outcome === "done") {
      setId("");
      setName("");
    } else if (outcome !== "cancelled")
      setSignInError(
        outcome === "claim" ? "stepUpClaimFailed" : "stepUpFailed",
      );
    if (outcome !== "cancelled") setRevision((n) => n + 1);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void request("/api/access", { signal: controller.signal })
      .then((r) => r.json() as Promise<Tree>)
      .then((d) => {
        if (!controller.signal.aborted) {
          setData(d);
          setError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [revision]);
  useEffect(() => {
    const controller = new AbortController();
    setResults([]);
    setLookupFailed(false);
    if (name.trim().length < 2) return;
    const timer = setTimeout(() => {
      void request(
        "/api/access/principals?" +
          new URLSearchParams({ kind, q: name.trim() }).toString(),
        { signal: controller.signal },
      )
        .then((r) => r.json() as Promise<DirectoryPrincipal[]>)
        .then((rows) => {
          if (!controller.signal.aborted) setResults(rows);
        })
        .catch(() => {
          if (!controller.signal.aborted) setLookupFailed(true);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [name, kind]);
  const { nodes, children, counts } = useMemo(() => {
    const nodes = new Map<string, Node>(),
      children = new Map<string, Node[]>(),
      counts = new Map<string, number>();
    for (const n of data?.nodes ?? []) {
      nodes.set(n.key, n);
      const list = children.get(n.parent ?? "") ?? [];
      list.push(n);
      children.set(n.parent ?? "", list);
    }
    for (const a of data?.assignments ?? [])
      counts.set(a.scope, (counts.get(a.scope) ?? 0) + 1);
    return { nodes, children, counts };
  }, [data]);
  const matches = useMemo(() => {
    if (!query.trim()) return null;
    const matching = new Set<string>();
    for (const n of nodes.values())
      if (n.name.toLowerCase().includes(query.trim().toLowerCase()))
        for (const key of scopePath(nodes, n.key)) matching.add(key);
    return matching;
  }, [query, nodes]);
  async function changeLevel(level: string) {
    setBusy(true);
    setError(false);
    setSignInError(undefined);
    try {
      const response = await fetch("/api/access/approval-level", {
        method: "PUT",
        headers: { "content-type": "application/json", prefer: "interactive" },
        body: JSON.stringify({ scope: selected, level: level || null }),
      });
      if (response.status === 428) {
        const data = (await response.json()) as {
          state: string;
          location: string;
        };
        setChallenge({
          ...data,
          description: t("scopeApproval") + " · " + selected,
        });
      } else if (!response.ok) setError(true);
      else setRevision((n) => n + 1);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  async function save(
    method: "PUT" | "DELETE",
    assignment: { principalId: string; kind: PrincipalKind; role?: AccessRole },
  ) {
    setBusy(true);
    setError(false);
    setSignInError(undefined);
    try {
      const response = await fetch("/api/access/assignments", {
        method,
        headers: { "content-type": "application/json", prefer: "interactive" },
        body: JSON.stringify({ ...assignment, scope: selected }),
      });
      if (response.status === 428) {
        const { state, location } = (await response.json()) as {
          state: string;
          location: string;
        };
        const target = nodes.get(selected);
        const description = [
          assignment.role ? t(roleLabel[assignment.role]) : t("accessRemove"),
          t(
            (
              {
                user: "accessUser",
                group: "accessGroup",
                servicePrincipal: "accessServicePrincipal",
              } as const
            )[assignment.kind],
          ),
          assignment.principalId,
          target ? label(target) : selected,
        ].join(" · ");
        setChallenge({ state, location, description });
        return;
      }
      if (!response.ok) throw new Error("Role assignment failed");
      setId("");
      setName("");
      setRevision((n) => n + 1);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const label = (n: Node) =>
    n.kind === "instance" ? t("accessInstance") : n.name;
  function branch(n: Node): React.ReactNode {
    if (matches && !matches.has(n.key)) return null;
    const descendants = children.get(n.key) ?? [],
      expanded = matches !== null || opened.has(n.key);
    return (
      <li key={n.key}>
        {descendants.length > 0 && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={label(n)}
            onClick={() => {
              const next = new Set(opened);
              if (expanded) next.delete(n.key);
              else next.add(n.key);
              setOpened(next);
            }}
          >
            {expanded ? "▾" : "▸"}
          </button>
        )}
        <button
          type="button"
          aria-current={selected === n.key ? "true" : undefined}
          onClick={() => {
            setSelected(n.key);
            setId("");
            setName("");
          }}
        >
          {label(n)} <small>({counts.get(n.key) ?? 0})</small>
        </button>
        {expanded && descendants.length > 0 && (
          <ul>{descendants.map(branch)}</ul>
        )}
      </li>
    );
  }
  const node = nodes.get(selected),
    path = scopePath(nodes, selected),
    assignments = data?.assignments.filter((a) => path.includes(a.scope)) ?? [];
  return (
    <section className="sheet access-view">
      {signInError && <p role="alert">{t(signInError)}</p>}
      {challenge && (
        <StepUpDialog challenge={challenge} finish={finishStepUp} />
      )}
      {error && (
        <p role="alert">
          {t("accessFailure")}{" "}
          <button
            onClick={() => {
              setRevision((n) => n + 1);
            }}
          >
            {t("retry")}
          </button>
        </p>
      )}
      <div className="access-columns">
        <nav aria-label={t("accessScopes")}>
          <input
            type="search"
            aria-label={t("accessSearch")}
            placeholder={t("accessSearch")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
          />
          <ul>{(children.get("") ?? []).map(branch)}</ul>
        </nav>
        {node?.manageable && (
          <section>
            <h2>{label(node)}</h2>
            <h3>{t("accessAssignments")}</h3>
            {selected !== "instance" && node.manageable && (
              <label>
                {t("scopeApproval")}
                <select
                  value={node.approvalLevel ?? ""}
                  disabled={busy}
                  onChange={(e) => void changeLevel(e.target.value)}
                >
                  <option value="">
                    {t("inheritedApproval")} ·{" "}
                    {t(
                      node.effectiveApprovalLevel === "none"
                        ? "versionNone"
                        : node.effectiveApprovalLevel === "four-eyes"
                          ? "versionFourEyes"
                          : "versionApprover",
                    )}
                  </option>
                  <option value="none">{t("versionNone")}</option>
                  <option value="approver">{t("versionApprover")}</option>
                  <option value="four-eyes">{t("versionFourEyes")}</option>
                </select>
              </label>
            )}
            {selected === "instance" && <p>{t("accessDirectoryAdmin")}</p>}
            {!assignments.length && <p>{t("accessEmpty")}</p>}
            <ul>
              {assignments.map((a) => (
                <li key={[a.scope, a.kind, a.principalId].join("|")}>
                  <strong>{t(roleLabel[a.role])}</strong> ·{" "}
                  {t(
                    (
                      {
                        user: "accessUser",
                        group: "accessGroup",
                        servicePrincipal: "accessServicePrincipal",
                      } as const
                    )[a.kind],
                  )}{" "}
                  · {a.principalId}
                  <small>
                    {a.scope === selected
                      ? t("accessDirect")
                      : t("accessInherited") +
                        " · " +
                        (nodes.get(a.scope)?.name ?? a.scope)}{" "}
                    · {a.assignedBy} ·{" "}
                    {new Date(a.assignedAt).toLocaleDateString()}
                  </small>
                  {a.scope === selected && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void save("DELETE", {
                          principalId: a.principalId,
                          kind: a.kind,
                        })
                      }
                    >
                      {!fresh && <LockClosed16Regular aria-hidden="true" />}{" "}
                      {t("accessRemove")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save("PUT", { kind, principalId: id.trim(), role });
              }}
            >
              <select
                aria-label={t("objectKind")}
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as PrincipalKind);
                  setId("");
                  setName("");
                }}
              >
                <option value="user">{t("accessUser")}</option>
                <option value="servicePrincipal">
                  {t("accessServicePrincipal")}
                </option>
                <option value="group">{t("accessGroup")}</option>
              </select>
              <label>
                {t("accessLookup")}
                <input
                  type="search"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setId("");
                  }}
                />
              </label>
              {lookupFailed && <small>{t("accessLookupFailed")}</small>}
              {results.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => {
                    setId(r.id);
                    setName("");
                  }}
                >
                  {r.name} · {r.id}
                </button>
              ))}
              <label>
                {t("accessID")}
                <input
                  required
                  pattern="[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}"
                  value={id}
                  onChange={(e) => {
                    setId(e.target.value);
                  }}
                />
              </label>
              <label>
                {t("accessRole")}
                <select
                  aria-label={t("accessRole")}
                  value={role}
                  onChange={(e) => {
                    setRole(e.target.value as AccessRole);
                  }}
                >
                  {accessRoles.map((r) => (
                    <option key={r} value={r}>
                      {t(roleLabel[r])}
                    </option>
                  ))}
                </select>
              </label>
              <button className="primary-button" disabled={busy}>
                {!fresh && <LockClosed16Regular aria-hidden="true" />}{" "}
                {t("accessAdd")}
              </button>
            </form>
          </section>
        )}
      </div>
    </section>
  );
}
