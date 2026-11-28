import { anyAddress, anyService, type Rule } from "@nsgfw/model";
import { useCallback, useEffect, useRef, useState } from "react";
import { useText } from "./Console.js";
import { RuleGrid } from "./RuleGrid.js";
import { RuleEditor } from "./RuleEditor.js";
import {
  discardChangeSet,
  readWorkspace,
  type RuleWorkspace as Workspace,
} from "./rule-api.js";
import "./rules.css";

export function RuleWorkspace({ changes }: { changes: boolean }) {
  const t = useText();
  const [data, setData] = useState<Workspace>(),
    [failure, setFailure] = useState<"workspaceFailure" | "stale" | null>(null),
    [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ rule: Rule; creating: boolean } | null>(
    null,
  );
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
  function create() {
    if (!data) return;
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
            <div className="rules-toolbar">
              <button className="primary-button" onClick={create}>
                {t("newRule")}
              </button>
            </div>
            <RuleGrid data={data} open={open} />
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
            setData(undefined);
            void load();
          }}
        />
      )}
    </>
  );
}
