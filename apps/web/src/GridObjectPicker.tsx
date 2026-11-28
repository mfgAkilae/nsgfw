import { useLayoutEffect, useRef, useState } from "react";
import { anyAddress, anyService, type Rule } from "@nsgfw/model";
import { useText } from "./Console.js";
import { ObjectEditor, type ObjectDraft } from "./ObjectEditor.js";
import { selectedReferences } from "./object-api.js";
import { ObjectPicker } from "./ObjectPicker.js";
import type { RuleWorkspace } from "./rule-api.js";

export interface ReferenceCell {
  rule: Rule;
  field: "source" | "destination" | "service";
  anchor: DOMRect;
}
export function GridObjectPicker({
  cell,
  data,
  update,
  edit,
  close,
}: {
  cell: ReferenceCell;
  data: RuleWorkspace;
  update: (data: RuleWorkspace) => void;
  edit: (rule: Rule) => void;
  close: () => void;
}) {
  const t = useText(),
    dialog = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState(cell.rule[cell.field]),
    [draft, setDraft] = useState<ObjectDraft | null>(null);
  const service = cell.field === "service";
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    const { width, height } = el.getBoundingClientRect();
    const left = Math.max(
      0,
      Math.min(cell.anchor.left, window.innerWidth - width),
    );
    const top = Math.max(
      0,
      Math.min(cell.anchor.bottom, window.innerHeight - height),
    );
    el.style.left = String(left) + "px";
    el.style.top = String(top) + "px";
    el.querySelector("select")?.focus();
  }, [cell]);
  function finish() {
    const original = cell.rule[cell.field];
    const refs = selectedReferences(original, selection);
    if (refs !== original) edit({ ...cell.rule, [cell.field]: refs });
    close();
  }
  return (
    <>
      <dialog
        className="grid-picker"
        ref={dialog}
        aria-label={t(cell.field)}
        onCancel={close}
        onKeyDown={(e) => {
          if (
            e.key === "Enter" &&
            e.target instanceof HTMLSelectElement &&
            e.target.multiple
          ) {
            e.preventDefault();
            finish();
          }
        }}
        onClick={(e) => {
          if (e.target !== e.currentTarget) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          )
            finish();
        }}
      >
        <label htmlFor="inline-reference">{t(cell.field)}</label>
        <ObjectPicker
          data={data}
          selection={selection}
          service={service}
          change={setSelection}
          open={setDraft}
          control={{ id: "inline-reference", "aria-invalid": false }}
        />
        <button className="basic-button" onClick={close}>
          {t("cancel")}
        </button>
        <button className="primary-button" onClick={finish}>
          {t("done")}
        </button>
      </dialog>
      {draft && (
        <ObjectEditor
          data={data}
          draft={draft}
          onClose={() => {
            setDraft(null);
          }}
          onSave={(next, value) => {
            update(next);
            if (draft.creating && value)
              setSelection((ids) => [
                ...ids.filter(
                  (id) => id !== (service ? anyService : anyAddress).id,
                ),
                value.id,
              ]);
            if (!value)
              setSelection((ids) => ids.filter((id) => id !== draft.object.id));
            setDraft(null);
          }}
        />
      )}
    </>
  );
}
