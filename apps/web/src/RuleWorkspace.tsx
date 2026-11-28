import {
  anyAddress,
  anyService,
  type Rule,
  type TableAction,
} from "@nsgfw/model";
import { useCallback, useEffect, useRef, useState } from "react";
import { useText } from "./Console.js";
import { RuleGrid } from "./RuleGrid.js";
import { RuleEditor } from "./RuleEditor.js";
import {
  discardChangeSet,
  readWorkspace,
  writeRule,
  writeTableAction,
  type FieldError,
  type RuleWorkspace as Workspace,
} from "./rule-api.js";
import type { MessageId } from "./messages.js";
import "./rules.css";

export function RuleWorkspace({ changes }: { changes: boolean }) {
  const t = useText();
  const [data, setData] = useState<Workspace>(),
    [failure, setFailure] = useState<"workspaceFailure" | "stale" | null>(null),
    [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ rule: Rule; creating: boolean } | null>(
    null,
  );
  const [editError, setEditError] = useState<MessageId | null>(null);
  const writing = useRef(false);
  const selected = useRef<string | undefined>(undefined);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await readWorkspace(signal);
      if (!signal?.aborted) {
        setData(next);
        setFailure(null);
      }
    } catch {
      if (!signal?.aborted) setFailure("workspaceFailure");
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);
  const open = useCallback((rule: Rule) => {
    selected.current = rule.id;
    setDraft({ rule, creating: false });
  }, []);
  async function update(change: Rule | TableAction) {
    if (!data || writing.current || busy || draft) return;
    if (
      "verb" in change &&
      change.verb === "delete" &&
      !window.confirm(t("confirmDelete", { count: String(change.ids.length) }))
    )
      return;
    writing.current = true;
    setBusy(true);
    setEditError(null);
    try {
      const response =
        "verb" in change
          ? await writeTableAction(change, data.token)
          : await writeRule(change, data.token, "edit", undefined);
      if (response.status === 409 || response.status === 404)
        setFailure("stale");
      else if (response.status === 422) {
        const body = (await response.json()) as { errors: FieldError[] };
        const code = body.errors[0]?.code;
        setEditError(
          code === "pastExpiry" || code === "emptySelection"
            ? code
            : code === "wrongReferenceKind" || code === "unknownReference"
              ? "badReference"
              : "badField",
        );
      } else if (!response.ok) setEditError("editFailure");
      else setData((await response.json()) as Workspace);
    } catch {
      setEditError("editFailure");
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }
  async function discard() {
    if (!data || !window.confirm(t("confirmDiscard"))) return;
    setBusy(true);
    try {
      const response = await discardChangeSet(data.token);
      if (response.status === 409) setFailure("stale");
      else if (!response.ok) setFailure("workspaceFailure");
      else {
        selected.current = undefined;
        await load();
      }
    } catch {
      setFailure("workspaceFailure");
    } finally {
      setBusy(false);
    }
  }
  if (failure)
    return (
      <div role="alert">
        {t(failure)}{" "}
        <button className="basic-button" onClick={() => void load()}>
          {t("retry")}
        </button>
      </div>
    );
  if (!data) return <p role="status">{t("loadingRules")}</p>;
  function create(after?: string) {
    if (!data) return;
    selected.current =
      after ??
      (data.rules.some((r) => r.id === selected.current)
        ? selected.current
        : undefined);
    setDraft({
      creating: true,
      rule: {
        id: crypto.randomUUID(),
        name: "",
        action: "deny",
        enabled: true,
        source: [anyAddress.id],
        destination: [anyAddress.id],
        service: [anyService.id],
        owner: { kind: "user", id: data.authorId },
        comment: "",
        ticketReference: "",
      },
    });
  }
  return (
    <>
      <div className="sheet" inert={busy}>
        {!changes && (
          <>
            {editError && (
              <p role="alert" className="feedback">
                {t(editError)}
              </p>
            )}
            <RuleGrid
              data={data}
              update={setData}
              busy={busy}
              create={create}
              open={open}
              edit={(r) => void update(r)}
              action={(a) => void update(a)}
            />
          </>
        )}
        {data.changeSet ? (
          <div className="rules-toolbar current-set">
            <div>
              <strong>{t("currentSet")}</strong>
              <small>
                {t("changedRules", {
                  count: String(data.changeSet.changedRuleIds.length),
                })}
              </small>
              {data.changeSet.changedObjectIds.length > 0 && (
                <small>
                  {t("changedObjects", {
                    count: String(data.changeSet.changedObjectIds.length),
                  })}
                </small>
              )}
            </div>
            <button
              className="basic-button"
              disabled={busy}
              onClick={() => void discard()}
            >
              {t("discard")}
            </button>
          </div>
        ) : (
          changes && <p className="rules-toolbar">{t("noSet")}</p>
        )}
      </div>
      {draft && (
        <RuleEditor
          key={draft.rule.id}
          initial={draft.rule}
          creating={draft.creating}
          after={draft.creating ? selected.current : undefined}
          data={data}
          onUpdate={setData}
          onClose={() => {
            setDraft(null);
            setBusy(true);
            void load().finally(() => {
              setBusy(false);
            });
          }}
        />
      )}
    </>
  );
}
