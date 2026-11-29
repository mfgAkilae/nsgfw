import type { ReferenceCell } from "./GridObjectPicker.js";
import type { ColDef, ICellRendererParams } from "ag-grid-community";
import type { Rule, TableAction } from "@nsgfw/model";
import type { RuleWorkspace } from "./rule-api.js";
import type { GridRow } from "./rule-table-rows.js";
import type { MessageId } from "./messages.js";

export interface GridControls {
  readOnly: boolean;
  data: RuleWorkspace;
  open: (rule: Rule) => void;
  action: (action: TableAction) => void;
  edit: (rule: Rule) => void;
}
type Text = (id: MessageId) => string;
type Renderer = ICellRendererParams<GridRow>;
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

export function columns(
  t: Text,
  controls: () => GridControls,
  pick: (cell: ReferenceCell) => void,
): ColDef<GridRow>[] {
  const columns: ColDef<GridRow>[] = [
    {
      field: "number",
      headerName: "#",
      minWidth: 94,
      maxWidth: 100,
      rowDrag: true,
      sortable: true,
      cellRenderer: ({ data }: Renderer) =>
        data?.rule &&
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
      valueGetter: (p) => p.data?.rule?.name,
      cellRenderer: ({ data }: Renderer) => {
        if (!data?.rule) return "";
        const cell = document.createElement("div");
        cell.className = "rule-name";
        const title = document.createElement("strong"),
          detail = document.createElement("small");
        title.textContent = data.rule.name;
        detail.textContent = [
          data.throughChangeSet ? t("throughChangeSet") : "",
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
      (field): ColDef<GridRow> => ({
        colId: field,
        headerName: t(field),
        cellDataType: false,
        valueGetter: (p) => p.data?.rule?.[field],
        valueFormatter: (p) => p.data?.[field] ?? "",
        onCellDoubleClicked: (p) => {
          const target = p.event?.target;
          if (p.data?.rule && target instanceof Element)
            pick({
              rule: p.data.rule,
              field,
              anchor: (
                target.closest(".ag-cell") ?? target
              ).getBoundingClientRect(),
            });
        },
        suppressKeyboardEvent: (p) => {
          if (
            !["Enter", "F2"].includes(p.event.key) ||
            !(p.event.target instanceof Element) ||
            !p.data?.rule
          )
            return false;
          p.event.preventDefault();
          pick({
            rule: p.data.rule,
            field,
            anchor: p.event.target.getBoundingClientRect(),
          });
          return true;
        },
      }),
    ),
    {
      colId: "action",
      headerName: t("action"),
      editable: true,
      sortable: true,
      minWidth: 110,
      valueGetter: (p) => p.data?.rule?.action,
      valueFormatter: ({ value: input, data }) => {
        const value: unknown = input;
        if (value !== "allow" && value !== "deny") return "";
        return data?.rule?.enabled === false
          ? value + " · " + t("disabledRule")
          : value;
      },
      cellEditor: "agSelectCellEditor",
      cellEditorParams: { values: ["allow", "deny"] },
    },
    {
      colId: "hits",
      headerName: t("hits"),
      valueGetter: ({ data }) => data?.hits?.count ?? null,
      valueFormatter: ({ data }) => data?.hits?.count.toLocaleString() ?? "—",
      tooltip: ({ data }) =>
        data?.hits
          ? [
              t("hitsOldest") +
                " " +
                new Date(data.hits.oldest).toLocaleString(),
              t("hitsNewest") +
                " " +
                new Date(data.hits.newest).toLocaleString(),
              t("hitsChecked") +
                " " +
                new Date(data.hits.checkedAt).toLocaleString(),
            ].join("\n")
          : undefined,
      sortable: true,
      minWidth: 94,
    },
    {
      colId: "comment",
      headerName: t("comment"),
      editable: true,
      minWidth: 145,
      valueGetter: (p) => p.data?.rule?.comment,
      cellEditor: "agTextCellEditor",
    },
    {
      colId: "controls",
      headerName: t("actions"),
      minWidth: 130,
      maxWidth: 145,
      cellRenderer: ({ data }: Renderer) => {
        if (!data?.rule) return "";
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
  if (!controls().readOnly) return columns;
  return columns
    .filter((c) => c.colId !== "controls")
    .map((c) => {
      c.editable = false;
      c.rowDrag = false;
      delete c.onCellDoubleClicked;
      delete c.suppressKeyboardEvent;
      if (c.field === "number") delete c.cellRenderer;
      return c;
    });
}
