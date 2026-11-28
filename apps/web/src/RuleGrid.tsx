import { useEffect, useRef } from "react";
import {
  ClientSideRowModelModule,
  createGrid,
  LocaleModule,
  RowStyleModule,
  type ICellRendererParams,
  ModuleRegistry,
  themeQuartz,
  type GridApi,
  type ColDef,
} from "ag-grid-community";
import { useIntl } from "react-intl";
import type { Rule } from "@nsgfw/model";
import type { RuleWorkspace } from "./rule-api.js";

ModuleRegistry.registerModules([
  ClientSideRowModelModule,
  LocaleModule,
  RowStyleModule,
]);
const theme = themeQuartz.withParams({
  fontFamily: "inherit",
  backgroundColor: "var(--surface)",
  foregroundColor: "var(--ink)",
  borderColor: "var(--line)",
  headerBackgroundColor: "var(--inset)",
  accentColor: "var(--accent)",
  browserColorScheme: "inherit",
});

export function RuleGrid({
  data,
  open,
}: {
  data: RuleWorkspace;
  open: (rule: Rule) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<GridApi<Rule> | undefined>(undefined);
  const intl = useIntl();
  useEffect(() => {
    if (!host.current) return;
    const table = createGrid<Rule>(host.current, {
      theme,
      rowHeight: 52,
      getRowClass: ({ data }) =>
        data
          ? ["flow-" + data.action, ...(data.enabled ? [] : ["rule-disabled"])]
          : [],
      getRowId: ({ data }) => data.id,
      defaultColDef: {
        sortable: false,
        resizable: true,
        minWidth: 80,
        flex: 1,
      },
      localeText: { noRowsToShow: intl.formatMessage({ id: "noRules" }) },
      onRowClicked: ({ data }) => {
        if (data) open(data);
      },
      onCellKeyDown: ({ event, data }) => {
        if (data && event instanceof KeyboardEvent && event.key === "Enter")
          open(data);
      },
    });
    api.current = table;
    return () => {
      table.destroy();
      api.current = undefined;
    };
  }, [intl, open]);
  useEffect(() => {
    const address = new Map(data.addresses.map((o) => [o.id, o.name]));
    const service = new Map(data.services.map((o) => [o.id, o.name]));
    const changed = new Set(data.changeSet?.changedRuleIds);
    const columns: ColDef<Rule>[] = [
      {
        headerName: "#",
        valueGetter: (p) => (p.node?.rowIndex ?? 0) + 1,
        minWidth: 54,
        maxWidth: 64,
      },
      {
        field: "name",
        minWidth: 180,
        cellRenderer: ({ data: rule }: ICellRendererParams<Rule>) => {
          if (!rule) return "";
          const cell = document.createElement("div");
          cell.className = "rule-name";
          const title = document.createElement("strong");
          title.textContent = rule.name;
          const detail = document.createElement("small");
          detail.textContent = [
            changed.has(rule.id) ? intl.formatMessage({ id: "edited" }) : "",
            rule.ticketReference,
            rule.owner.id,
            rule.id,
          ]
            .filter(Boolean)
            .join(" · ");
          cell.title = detail.textContent;
          cell.append(title, detail);
          return cell;
        },
      },
      ...(["source", "destination", "service"] as const).map((field) => ({
        field,
        valueGetter: ({ data: rule }: { data: Rule | undefined }) =>
          rule?.[field]
            .map(
              (id) => (field === "service" ? service : address).get(id) ?? id,
            )
            .join(", "),
      })),
      {
        field: "action",
        valueFormatter: ({ data: rule }) =>
          rule?.enabled === false
            ? rule.action + " · " + intl.formatMessage({ id: "disabledRule" })
            : (rule?.action ?? ""),
      },
      { colId: "hits", valueGetter: () => "—", maxWidth: 76 },
      { field: "comment", minWidth: 145 },
    ];
    for (const col of columns) {
      if (!col.headerName)
        col.headerName = intl.formatMessage({
          id: col.field ?? col.colId ?? "name",
        });
    }
    api.current?.setGridOption("columnDefs", columns);
    api.current?.setGridOption("rowData", data.rules);
  }, [data, intl, open]);
  return <div className="rule-grid" ref={host} />;
}
