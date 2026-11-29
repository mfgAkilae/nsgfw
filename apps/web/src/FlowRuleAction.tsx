import { useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import type { FlowDays, FlowDirection, Rule, ZoneSettings } from "@nsgfw/model";
import { afterDraftWrite } from "./draft-events.js";
import { useText } from "./messages.js";
import { RuleEditor } from "./RuleEditor.js";
import { readWorkspace, type RuleWorkspace } from "./rule-api.js";

export function FlowRuleAction({
  path,
  ruleKey,
  direction,
  days,
  token,
  settings,
  onWrite,
}: {
  path: string;
  ruleKey: string;
  direction: FlowDirection;
  days: FlowDays;
  token?: string;
  settings?: ZoneSettings;
  onWrite?: (token: string) => void;
}) {
  const t = useText();
  const client = useQueryClient();
  const [draft, setDraft] = useState<{ rule: Rule; data: RuleWorkspace }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"stale" | "editFailure" | "flowBusy">();
  async function create() {
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch(path + "/flows/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: ruleKey,
          direction,
          settings,
          days,
          token: token ?? (await readWorkspace()).token,
        }),
      });
      if (response.status === 401 || response.status === 403)
        void client.invalidateQueries({ queryKey: ["session"] });
      if (response.status === 429) {
        setError("flowBusy");
        return;
      }
      if (response.status === 409) {
        setError("stale");
        return;
      }
      if (!response.ok) throw new Error("Could not create Rule");
      const data = (await response.json()) as RuleWorkspace & {
        createdRuleId: string;
      };
      const rule = data.rules.find((item) => item.id === data.createdRuleId);
      if (!rule) throw new Error("Missing new Rule");
      setDraft({ rule, data });
      afterDraftWrite(response, data.changeSet?.id);
    } catch {
      setError("editFailure");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="basic-button"
        disabled={busy || !!draft}
        onClick={() => void create()}
      >
        {t("newRule")}
      </button>
      {error && <span role="alert">{t(error)}</span>}
      {draft &&
        createPortal(
          <RuleEditor
            initial={draft.rule}
            data={draft.data}
            creating={false}
            selectName
            onUpdate={(data) => {
              setDraft({ rule: draft.rule, data });
            }}
            onClose={() => {
              onWrite?.(draft.data.token);
              setDraft(undefined);
            }}
          />,
          document.body,
        )}
    </>
  );
}
