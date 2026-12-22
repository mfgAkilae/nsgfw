import { EditWarning } from "./EditWarning.js";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Rule } from "@nsgfw/model";
import { useText } from "./Console.js";
import type { MessageId } from "./messages.js";
import {
  writeConflict,
  writeRule,
  writtenWorkspace,
  type FieldError,
  type RuleWorkspace,
} from "./rule-api.js";

import { ObjectEditor, type ObjectDraft } from "./ObjectEditor.js";
import { ObjectPicker } from "./ObjectPicker.js";
import { RuleWarnings } from "./RuleWarnings.js";
import "./rules.css";

const validation: Record<string, MessageId> = {
  emptySelection: "emptySelection",
  unknownReference: "badReference",
  wrongReferenceKind: "badReference",
  invalidDate: "badDate",
  pastExpiry: "pastExpiry",
};
export function RuleEditor({
  initial,
  creating: initiallyCreating,
  after,
  selectName = false,
  data,
  onUpdate,
  onClose,
}: {
  initial: Rule;
  creating: boolean;
  after?: string | undefined;
  selectName?: boolean;
  data: RuleWorkspace;
  onUpdate: (data: RuleWorkspace) => void;
  onClose: () => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null),
    expiryInput = useRef<HTMLInputElement>(null);
  const creating =
    initiallyCreating && !data.rules.some((r) => r.id === initial.id);
  const [rule, setRule] = useState(initial),
    [errors, setErrors] = useState<FieldError[]>([]),
    [incompleteExpiry, setIncompleteExpiry] = useState(false),
    [failure, setFailure] = useState<
      "editFailure" | "refreshFailure" | "settingsConflict" | "stale" | null
    >(null),
    [busy, setBusy] = useState(false);
  type Selection = "source" | "destination" | "service";
  const [objectDraft, setObjectDraft] = useState<
    (ObjectDraft & { field: Selection }) | null
  >(null);
  async function openObject(draft: ObjectDraft, field: Selection) {
    setBusy(true);
    await queue.current;
    if (!stale.current) setObjectDraft({ ...draft, field });
    setBusy(false);
  }
  const token = useRef(data.token),
    workspace = useRef(data),
    last = useRef<Rule | undefined>(creating ? undefined : initial);
  const queue = useRef(Promise.resolve(true)),
    stale = useRef(false);
  useEffect(() => {
    dialog.current?.showModal();
    const name = dialog.current?.querySelector("input");
    name?.focus();
    if (selectName) name?.select();
  }, [selectName]);
  const [focusRequest, setFocusRequest] = useState(0);
  useLayoutEffect(() => {
    // Focus after the invalid fields are rendered and re-enabled, before the
    // user can start typing into another input.
    if (focusRequest)
      dialog.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?.focus();
  }, [focusRequest]);
  function persist(value: Rule) {
    // A partially filled native date control also returns an empty value.
    // Check the control before queuing a write that would clear the expiry.
    if (expiryInput.current?.validity.badInput) {
      setErrors([]);
      setIncompleteExpiry(true);
      return Promise.resolve(false);
    }
    setIncompleteExpiry(false);
    async function send() {
      if (stale.current) return false;
      if (
        last.current &&
        JSON.stringify(last.current) === JSON.stringify(value)
      ) {
        setErrors([]);
        setFailure(null);
        return true;
      }
      try {
        const sent = token.current;
        const response = await writeRule(
          value,
          sent,
          last.current ? "edit" : "create",
          after,
        );
        if (response.status === 422) {
          const result = (await response.json()) as { errors: FieldError[] };
          setErrors(result.errors);
          setFailure(null);
          return false;
        }
        if (response.status === 409) {
          if (
            (await writeConflict(response)).reason === "unresolvedConflicts"
          ) {
            setErrors([]);
            setFailure("settingsConflict");
            return false;
          }
          stale.current = true;
          setFailure("stale");
          return false;
        }
        if (!response.ok) throw new Error("Rule write failed");
        // Queued writes merge into the workspace of the previous write, which
        // the parent may not have rendered yet.
        const next = await writtenWorkspace(response, workspace.current, sent);
        token.current = next.token;
        last.current = value;
        setErrors([]);
        if (!next.workspace) {
          setFailure("refreshFailure");
          return true;
        }
        workspace.current = next.workspace;
        setFailure(null);
        onUpdate(next.workspace);
        return true;
      } catch {
        setFailure("editFailure");
        return false;
      }
    }
    queue.current = queue.current.then(send);
    return queue.current;
  }
  async function close() {
    setBusy(true);
    await queue.current;
    onClose();
  }
  async function done(closeAfterSave = true) {
    setBusy(true);
    const saved = await persist(rule);
    if (saved && closeAfterSave) {
      onClose();
      return;
    }
    setBusy(false);
    if (!saved) setFocusRequest((n) => n + 1);
  }
  function change<K extends keyof Rule>(field: K, value: Rule[K]) {
    setRule((prev) => ({ ...prev, [field]: value }));
  }
  function field(
    id: string,
    label: MessageId,
    control: (props: {
      id: string;
      "aria-invalid": boolean;
      "aria-describedby"?: string;
    }) => ReactNode,
  ) {
    const error = errors.find(
      (e) => e.params.path.slice(0, id.split(".").length).join(".") === id,
    );
    const message =
      id === "expiryDate" && incompleteExpiry
        ? "badDate"
        : error && (validation[error.code] ?? "badField");
    const input = "edit-" + id;
    return (
      <div className="rule-field">
        <label htmlFor={input}>{t(label)}</label>
        {control({
          id: input,
          "aria-invalid": Boolean(message),
          ...(message && { "aria-describedby": input + "-error" }),
        })}
        {message && (
          <small id={input + "-error"} role="alert">
            {t(message)}
          </small>
        )}
      </div>
    );
  }
  return (
    <>
      <dialog
        className="rule-editor"
        ref={dialog}
        aria-labelledby="rule-editor-title"
        onCancel={(e) => {
          e.preventDefault();
          if (busy) return;
          if (creating || stale.current) void close();
          else void done();
        }}
      >
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void done();
          }}
          onBlur={(e) => {
            if (
              !creating &&
              !stale.current &&
              e.target.matches("input,textarea,select")
            )
              void persist(rule);
          }}
        >
          <header>
            <h2 id="rule-editor-title">
              {t(creating ? "newRule" : "editRule")}
            </h2>
            <EditWarning kind="rule" id={rule.id} />
            <small>ID · {rule.id}</small>
          </header>
          <fieldset disabled={busy || failure === "stale"}>
            {field("name", "name", (props) => (
              <input
                {...props}
                value={rule.name}
                onChange={(e) => {
                  change("name", e.target.value);
                }}
              />
            ))}
            {field("action", "action", (props) => (
              <select
                {...props}
                value={rule.action}
                onChange={(e) => {
                  change("action", e.target.value as Rule["action"]);
                }}
              >
                <option>allow</option>
                <option>deny</option>
              </select>
            ))}
            <label className="enabled-check">
              <input
                type="checkbox"
                checked={rule.enabled}
                onChange={(e) => {
                  change("enabled", e.target.checked);
                }}
              />
              {t("enabled")}
            </label>
            {(["source", "destination", "service"] as const).map((key) => (
              <div key={key}>
                {field(key, key, (props) => (
                  <ObjectPicker
                    data={data}
                    service={key === "service"}
                    selection={rule[key]}
                    control={props}
                    change={(ids) => {
                      change(key, ids);
                    }}
                    open={(draft) => void openObject(draft, key)}
                  />
                ))}
              </div>
            ))}
            {field("ticketReference", "ticket", (props) => (
              <input
                {...props}
                value={rule.ticketReference}
                onChange={(e) => {
                  change("ticketReference", e.target.value);
                }}
              />
            ))}
            {field("owner.kind", "ownerKind", (props) => (
              <select
                {...props}
                value={rule.owner.kind}
                onChange={(e) => {
                  change("owner", {
                    ...rule.owner,
                    kind: e.target.value as "group" | "user",
                  });
                }}
              >
                <option>user</option>
                <option>group</option>
              </select>
            ))}
            {field("owner.id", "owner", (props) => (
              <input
                {...props}
                value={rule.owner.id}
                onChange={(e) => {
                  change("owner", { ...rule.owner, id: e.target.value });
                }}
              />
            ))}
            {field("expiryDate", "expiry", (props) => (
              <input
                ref={expiryInput}
                type="date"
                {...props}
                value={rule.expiryDate ?? ""}
                onChange={(e) => {
                  change("expiryDate", e.target.value || undefined);
                }}
              />
            ))}
            {field("comment", "comment", (props) => (
              <textarea
                {...props}
                value={rule.comment}
                onChange={(e) => {
                  change("comment", e.target.value);
                }}
              />
            ))}
          </fieldset>
          <RuleWarnings rule={rule} data={data}>
            {creating && failure !== "stale" && (
              <button
                className="basic-button"
                type="button"
                disabled={busy}
                onClick={() => void done(false)}
              >
                {t("saveAndCheckWarnings")}
              </button>
            )}
          </RuleWarnings>
          {failure && <p role="alert">{t(failure)}</p>}
          <footer>
            {(creating || errors.length > 0 || incompleteExpiry || failure) && (
              <button
                className="basic-button"
                type="button"
                disabled={busy}
                onClick={() => void close()}
              >
                {t(creating ? "cancel" : "close")}
              </button>
            )}
            {failure !== "stale" && (
              <button className="primary-button" disabled={busy}>
                {t(creating ? "addRule" : "done")}
              </button>
            )}
          </footer>
        </form>
      </dialog>
      {objectDraft && (
        <ObjectEditor
          data={{ ...data, token: token.current }}
          draft={objectDraft}
          onClose={() => {
            setObjectDraft(null);
          }}
          onSave={(next, obj) => {
            workspace.current = next;
            token.current = next.token;
            setFailure((prev) => (prev === "refreshFailure" ? null : prev));
            onUpdate(next);
            if (objectDraft.creating && obj) {
              const field = objectDraft.field;
              change(field, [
                ...rule[field].filter(
                  (id) =>
                    id !==
                    (field === "service"
                      ? "builtin:any-service"
                      : "builtin:any-address"),
                ),
                obj.id,
              ]);
            } else if (!obj) {
              setRule((prev) => ({
                ...prev,
                ...Object.fromEntries(
                  (["source", "destination", "service"] as const).map((k) => [
                    k,
                    prev[k].filter((id) => id !== objectDraft.object.id),
                  ]),
                ),
              }));
            }
            setObjectDraft(null);
          }}
        />
      )}
    </>
  );
}
