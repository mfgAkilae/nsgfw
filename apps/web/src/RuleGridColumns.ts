import type {
  ColDef,
  ICellEditorParams,
  ICellRendererParams,
} from "ag-grid-community";
import type { Rule, TableAction } from "@nsgfw/model";
import type { Option as CatalogOption, RuleWorkspace } from "./rule-api.js";
import type { TableRow } from "./rule-table-rows.js";
import type { MessageId } from "./messages.js";

export interface GridControls {
  data: RuleWorkspace;
  open: (rule: Rule) => void;
  action: (action: TableAction) => void;
  edit: (rule: Rule) => void;
}
type Text = (id: MessageId) => string;
type Renderer = ICellRendererParams<TableRow>;
function button(label: string, caption: string, click: () => void) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "grid-action";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.textContent = caption;
  b.onclick = (e) => {
    e.stopPropagation();
    click();
  };
  return b;
}

// Community popup editor. Only the selected stable IDs leave the editor.
class ReferenceEditor {
  private readonly root = document.createElement("div");
  private readonly list = document.createElement("select");
  private original: string[] = [];
  init(
    p: ICellEditorParams<TableRow, string[]> & {
      options: CatalogOption[];
      label: string;
      done: string;
    },
  ) {
    this.root.className = "grid-picker";
    this.list.multiple = true;
    this.list.size = Math.max(2, Math.min(8, p.options.length));
    this.list.setAttribute("aria-label", p.label);
    this.original = p.value ?? [];
    const selected = new Set(this.original);
    for (const item of p.options) {
      this.list.add(
        new Option(item.name, item.id, false, selected.has(item.id)),
      );
    }
    this.root.append(
      this.list,
      button(p.done, p.done, () => {
        p.stopEditing();
      }),
    );
  }
  getGui() {
    return this.root;
  }
  getValue() {
    const selected = new Set(
      Array.from(this.list.selectedOptions, (o) => o.value),
    );
    const originalIds = new Set(this.original);
    const added = [...selected].filter((id) => !originalIds.has(id));
    const retained = this.original.filter((id) => selected.has(id));
    return !added.length && retained.length === this.original.length
      ? this.original
      : [...retained, ...added];
  }
  afterGuiAttached() {
    this.list.focus();
  }
}

export function columns(
  t: Text,
  controls: () => GridControls,
): ColDef<TableRow>[] {
  const columns: ColDef<TableRow>[] = [
    {
      field: "number",
      headerName: "#",
      minWidth: 94,
      maxWidth: 100,
      rowDrag: true,
      sortable: true,
      cellRenderer: ({ data }: Renderer) =>
        data &&
        button(
          t("details") + " · " + data.rule.name,
          String(data.number),
          () => {
            controls().open(data.rule);
          },
        ),
    },
    {
      colId: "name",
      headerName: t("name"),
      minWidth: 175,
      sortable: true,
      editable: true,
      cellEditor: "agTextCellEditor",
      valueGetter: (p) => p.data?.rule.name,
      cellRenderer: ({ data }: Renderer) => {
        if (!data) return "";
        const cell = document.createElement("div");
        cell.className = "rule-name";
        const title = document.createElement("strong"),
          detail = document.createElement("small");
        title.textContent = data.rule.name;
        detail.textContent = [
          data.changed ? t("edited") : "",
          data.rule.ticketReference,
          data.rule.owner.id,
          data.rule.id,
        ]
          .filter(Boolean)
          .join(" · ");
        cell.title = detail.textContent;
        cell.append(title, detail);
        return cell;
      },
    },
    ...(["source", "destination", "service"] as const).map(
      (field): ColDef<TableRow> => ({
        colId: field,
        headerName: t(field),
        editable: true,
        cellDataType: false,
        valueGetter: (p) => p.data?.rule[field],
        valueFormatter: (p) => p.data?.[field] ?? "",
        cellEditor: ReferenceEditor,
        cellEditorPopup: true,
        cellEditorPopupPosition: "under",
        cellEditorParams: () => ({
          options:
            field === "service"
              ? controls().data.services
              : controls().data.addresses,
          label: t(field),
          done: t("done"),
        }),
      }),
    ),
    {
      colId: "action",
      headerName: t("action"),
      editable: true,
      sortable: true,
      minWidth: 110,
      valueGetter: (p) => p.data?.rule.action,
      valueFormatter: ({ value: input, data }) => {
        const value: unknown = input;
        if (value !== "allow" && value !== "deny") return "";
        return data?.rule.enabled === false
          ? value + " · " + t("disabledRule")
          : value;
      },
      cellEditor: "agSelectCellEditor",
      cellEditorParams: { values: ["allow", "deny"] },
    },
    {
      colId: "hits",
      headerName: t("hits"),
      valueGetter: () => "—",
      minWidth: 66,
      maxWidth: 76,
    },
    {
      colId: "comment",
      headerName: t("comment"),
      editable: true,
      minWidth: 145,
      valueGetter: (p) => p.data?.rule.comment,
      cellEditor: "agTextCellEditor",
    },
    {
      colId: "controls",
      headerName: t("actions"),
      minWidth: 130,
      maxWidth: 145,
      cellRenderer: ({ data }: Renderer) => {
        if (!data) return "";
        const actions = document.createElement("div");
        actions.className = "grid-actions";
        for (const [verb, symbol] of [
          [
            data.rule.enabled ? "disable" : "enable",
            data.rule.enabled ? "Ⅱ" : "▷",
          ],
          ["clone", "⧉"],
          ["delete", "×"],
        ] as const)
          actions.append(
            button(t(verb), symbol, () => {
              controls().action({ verb, ids: [data.rule.id] });
            }),
          );
        return actions;
      },
    },
  ];
  return columns;
}
