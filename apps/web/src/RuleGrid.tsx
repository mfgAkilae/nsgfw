import { EditWarning } from "./EditWarning.js";
import { GridObjectPicker, type ReferenceCell } from "./GridObjectPicker.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ClientSideRowModelModule,
  ColumnApiModule,
  createGrid,
  ExternalFilterModule,
  LocaleModule,
  ModuleRegistry,
  RenderApiModule,
  RowApiModule,
  RowDragModule,
  RowSelectionModule,
  RowStyleModule,
  SelectEditorModule,
  TextEditorModule,
  TooltipModule,
  themeQuartz,
  type GridApi,
  type RowDragEvent,
} from "ag-grid-community";
import { AG_GRID_LOCALE_DE_DE } from "@ag-grid-community/locale";
import { useIntl } from "react-intl";
import type { Rule } from "@nsgfw/model";
import { useText } from "./Console.js";
import { columns, type GridControls } from "./RuleGridColumns.js";
import {
  filters,
  matches,
  tableRows,
  type RuleFilter,
  type TableRow,
} from "./rule-table-rows.js";

ModuleRegistry.registerModules([
  ClientSideRowModelModule,
  ColumnApiModule,
  ExternalFilterModule,
  LocaleModule,
  RenderApiModule,
  RowApiModule,
  RowDragModule,
  RowSelectionModule,
  RowStyleModule,
  SelectEditorModule,
  TextEditorModule,
  TooltipModule,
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

function dropSide(e: RowDragEvent<TableRow>) {
  return e.y < (e.overNode?.rowTop ?? 0) + (e.overNode?.rowHeight ?? 52) / 2
    ? "before"
    : "after";
}

export function RuleGrid(
  props: GridControls & {
    busy: boolean;
    update: (data: GridControls["data"]) => void;
    create: (after?: string) => void;
  },
) {
  const intl = useIntl(),
    t = useText();
  const host = useRef<HTMLDivElement>(null),
    api = useRef<GridApi<TableRow> | undefined>(undefined);
  const previous = useRef(new Map<string, TableRow>());
  const current = useRef(props);
  const editedCell = useRef<{ ruleId: string; column: string } | null>(null);
  const [focusedRule, setFocusedRule] = useState<string>();
  const [query, setQuery] = useState(""),
    [active, setActive] = useState(new Set<RuleFilter>());
  const [objectFilter, setObjectFilter] = useState<string | undefined>();
  const filter = useRef({ query: "", active, objectFilter });
  const [counts, setCounts] = useState({
    deny: 0,
    disabled: 0,
    expiring: 0,
    changed: 0,
  });
  const [visible, setVisible] = useState(0),
    [selected, setSelected] = useState<string[]>([]);
  const [sorted, setSorted] = useState(false);
  const [menu, setMenu] = useState<{
    rule: Rule;
    x: number;
    y: number;
    refs: string[];
  } | null>(null);
  const [referenceCell, setReferenceCell] = useState<ReferenceCell | null>(
    null,
  );
  const [moving, setMoving] = useState<string[] | null>(null);
  const menuDialog = useRef<HTMLDialogElement>(null),
    moveDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    current.current = props;
  });
  useEffect(() => {
    if (!host.current) return;
    setSelected([]);
    setSorted(false);
    const table = createGrid<TableRow>(host.current, {
      theme,
      rowHeight: 52,
      animateRows: false,
      enableBrowserTooltips: true,
      readOnlyEdit: true,
      onCellFocused: (event) => {
        setFocusedRule(
          event.rowIndex === null
            ? undefined
            : event.api.getDisplayedRowAtIndex(event.rowIndex)?.data?.rule.id,
        );
      },
      stopEditingWhenCellsLoseFocus: true,
      selectionColumnDef: {
        width: 42,
        minWidth: 42,
        maxWidth: 42,
        resizable: false,
      },
      ...(!current.current.readOnly && {
        rowSelection: {
          mode: "multiRow",
          selectAll: "filtered",
          enableClickSelection: false,
        },
      }),
      rowClassRules: {
        "flow-deny": (p) => p.data?.rule.action === "deny",
        "flow-allow": (p) => p.data?.rule.action === "allow",
        "rule-disabled": (p) => !p.data?.rule.enabled,
      },
      getRowId: (p) => p.data.rule.id,
      defaultColDef: {
        sortable: false,
        resizable: true,
        minWidth: 94,
        flex: 1,
        cellDataType: false,
      },
      columnDefs: columns(
        (id) => intl.formatMessage({ id }),
        () => current.current,
        setReferenceCell,
      ),
      localeText: {
        ...(intl.locale === "de" && AG_GRID_LOCALE_DE_DE),
        noRowsToShow: intl.formatMessage({ id: "noRules" }),
        noMatchingRows: intl.formatMessage({ id: "noMatches" }),
      },
      isExternalFilterPresent: () =>
        !!filter.current.query || filter.current.active.size > 0,
      doesExternalFilterPass: ({ data }) =>
        !!data &&
        matches(
          data,
          filter.current.query,
          filter.current.active,
          filter.current.objectFilter,
        ),
      onModelUpdated: (e) => {
        setVisible(e.api.getDisplayedRowCount());
      },
      onSelectionChanged: (e) => {
        setSelected(e.api.getSelectedRows().map((r) => r.rule.id));
      },
      onSortChanged: (e) => {
        const sorted = e.api.getColumnState().some((c) => c.sort);
        e.api.setGridOption("suppressRowDrag", sorted);
        setSorted(sorted);
      },
      onRowDragMove: (e) => {
        if (!e.overNode) return;
        e.api.setRowDropPositionIndicator({
          row: e.overNode,
          dropIndicatorPosition: dropSide(e) === "before" ? "above" : "below",
        });
      },
      onRowDragEnd: (e) => {
        const target = e.overNode?.data?.rule.id,
          dragged = e.node.data?.rule.id;
        if (!target || !dragged || e.api.getColumnState().some((c) => c.sort))
          return;
        const ids = e.node.isSelected()
          ? e.api.getSelectedRows().map((r) => r.rule.id)
          : [dragged];
        if (!ids.includes(target))
          current.current.action({
            verb: "move",
            ids,
            target,
            side: dropSide(e),
          });
      },
      onCellContextMenu: (e) => {
        const event = e.event;
        if (
          current.current.readOnly ||
          !e.data ||
          !(event instanceof MouseEvent)
        )
          return;
        event.preventDefault();
        const field = e.column.getColId();
        const refs =
          field === "source" || field === "destination" || field === "service"
            ? e.data.rule[field]
            : [];
        setMenu({
          rule: e.data.rule,
          x: event.clientX,
          y: event.clientY,
          refs,
        });
      },
      onCellEditRequest: (e) => {
        if (e.newValue === e.oldValue) return;
        const field = e.column.getColId(),
          value: unknown = e.newValue;
        if (
          !["name", "comment", "action"].includes(field) ||
          typeof value !== "string"
        )
          return;
        editedCell.current = { ruleId: e.data.rule.id, column: field };
        current.current.edit({ ...e.data.rule, [field]: value });
      },
    });
    api.current = table;
    return () => {
      table.destroy();
      api.current = undefined;
    };
  }, [intl, props.readOnly]);
  useEffect(() => {
    const old = previous.current;
    const model = tableRows(props.data, old);
    previous.current = new Map(model.rows.map((row) => [row.rule.id, row]));
    api.current?.setGridOption("rowData", model.rows);
    // Several renderers also display metadata (the disabled state or ticket)
    // besides the editable cell value. Refresh only changed, rendered rows.
    const grid = api.current;
    const affected = grid
      ?.getRenderedNodes()
      .filter(
        (n) =>
          n.data &&
          old.has(n.data.rule.id) &&
          old.get(n.data.rule.id) !== n.data,
      );
    if (affected?.length)
      grid?.refreshCells({ rowNodes: affected, force: true });
    setCounts(model.counts);
  }, [props.data, intl, props.readOnly]);
  useEffect(() => {
    if (props.busy || !editedCell.current) return;
    const { ruleId, column } = editedCell.current;
    editedCell.current = null;
    const grid = api.current;
    const rowIndex = grid?.getRowNode(ruleId)?.rowIndex;
    if (grid && rowIndex != null && document.activeElement === document.body)
      grid.setFocusedCell(rowIndex, column);
  }, [props.busy]);
  useEffect(() => {
    filter.current = {
      query: query.trim().toLocaleLowerCase(),
      active,
      objectFilter,
    };
    api.current?.onFilterChanged();
  }, [active, query, intl, objectFilter]);
  useEffect(() => {
    if (menu) menuDialog.current?.showModal();
    if (moving) moveDialog.current?.showModal();
  }, [menu, moving]);

  function toggle(key: RuleFilter) {
    const next = new Set(active);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setActive(next);
  }
  function moveToEdge(rule: Rule, side: "before" | "after") {
    const target =
      side === "before" ? props.data.rules[0] : props.data.rules.at(-1);
    if (target && target.id !== rule.id)
      props.action({ verb: "move", ids: [rule.id], target: target.id, side });
  }
  return (
    <>
      {!props.readOnly && focusedRule && (
        <EditWarning kind="rule" id={focusedRule} />
      )}
      <div className="rules-toolbar table-search">
        {!props.readOnly && (
          <button
            className="primary-button"
            onClick={() => {
              props.create(selected[0]);
            }}
          >
            {t("newRule")}
          </button>
        )}
        <input
          type="search"
          aria-label={t("searchRules")}
          placeholder={t("searchRules")}
          value={query}
          onChange={(e) => {
            setObjectFilter(undefined);
            setQuery(e.target.value);
          }}
        />
        <span aria-live="polite">
          {t("visibleRules", {
            visible: String(visible),
            total: String(props.data.rules.length),
          })}
        </span>
      </div>
      {props.data.scoped && (
        <p>
          {t("coverageCount", {
            visible: props.data.rules.length,
            total: props.data.totalRules,
          })}
        </p>
      )}
      <div className="rule-filters">
        {selected.length ? (
          <>
            <strong>
              {t("selectedRules", { count: String(selected.length) })}
            </strong>
            {(["enable", "disable", "clone", "delete"] as const).map((verb) => (
              <button
                className="basic-button"
                key={verb}
                onClick={() => {
                  props.action({ verb, ids: selected });
                }}
              >
                {t(verb)}
              </button>
            ))}
            <button
              className="basic-button"
              disabled={sorted}
              onClick={() => {
                setMoving(selected);
              }}
            >
              {t("moveTo")}
            </button>
            <button
              className="basic-button"
              onClick={() => api.current?.deselectAll()}
            >
              {t("clearSelection")}
            </button>
          </>
        ) : (
          filters.map((key) => (
            <button
              className="rule-filter"
              key={key}
              aria-pressed={active.has(key)}
              onClick={() => {
                toggle(key);
              }}
            >
              {t(key)} · {counts[key]}
            </button>
          ))
        )}
      </div>
      <div
        className="rule-grid"
        ref={host}
        onContextMenu={(event) => {
          event.preventDefault();
        }}
      />
      {menu && (
        <dialog
          className="rule-menu"
          ref={menuDialog}
          style={{
            left: Math.max(0, Math.min(menu.x, window.innerWidth - 240)),
            top: Math.max(0, Math.min(menu.y, window.innerHeight - 350)),
          }}
          onCancel={() => {
            setMenu(null);
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setMenu(null);
          }}
        >
          <div
            onClick={() => {
              setMenu(null);
            }}
          >
            <button
              onClick={() => {
                props.open(menu.rule);
              }}
            >
              {t("details")}
            </button>
            <button
              onClick={() => {
                props.create(menu.rule.id);
              }}
            >
              {t("newBelow")}
            </button>
            {(
              [
                menu.rule.enabled ? "disable" : "enable",
                "clone",
                "delete",
              ] as const
            ).map((verb) => (
              <button
                key={verb}
                onClick={() => {
                  props.action({ verb, ids: [menu.rule.id] });
                }}
              >
                {t(verb)}
              </button>
            ))}
            <button
              disabled={sorted}
              onClick={() => {
                moveToEdge(menu.rule, "before");
              }}
            >
              {t("moveTop")}
            </button>
            <button
              disabled={sorted}
              onClick={() => {
                moveToEdge(menu.rule, "after");
              }}
            >
              {t("moveBottom")}
            </button>
            {menu.refs.map((id) => (
              <button
                key={id}
                onClick={() => {
                  setActive(new Set());
                  setObjectFilter(id);
                  setQuery(id);
                }}
              >
                {t("rulesWithObject")} · {id}
              </button>
            ))}
          </div>
        </dialog>
      )}
      {referenceCell && (
        <GridObjectPicker
          cell={referenceCell}
          data={props.data}
          update={props.update}
          edit={(rule) => {
            editedCell.current = {
              ruleId: rule.id,
              column: referenceCell.field,
            };
            props.edit(rule);
          }}
          close={() => {
            setReferenceCell(null);
          }}
        />
      )}
      {moving && (
        <dialog
          className="move-dialog"
          ref={moveDialog}
          onCancel={() => {
            setMoving(null);
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const number = Number(form.get("number"));
              const target = props.data.rules.find(
                (r) => props.data.ruleNumbers[r.id] === number,
              );
              if (!target || moving.includes(target.id)) {
                const input = e.currentTarget.elements.namedItem(
                  "number",
                ) as HTMLInputElement;
                input.setCustomValidity(t("moveOutside"));
                input.reportValidity();
                return;
              }
              props.action({
                verb: "move",
                ids: moving,
                target: target.id,
                side: form.get("side") === "before" ? "before" : "after",
              });
              setMoving(null);
            }}
          >
            <h2>{t("moveTo")}</h2>
            <select name="side" aria-label={t("position")}>
              <option value="before">{t("before")}</option>
              <option value="after">{t("after")}</option>
            </select>
            <label>
              {t("ruleNumber")}{" "}
              <input
                name="number"
                type="number"
                min={1}
                max={props.data.totalRules}
                required
                onInput={(e) => {
                  e.currentTarget.setCustomValidity("");
                }}
              />
            </label>
            <button
              className="basic-button"
              type="button"
              onClick={() => {
                setMoving(null);
              }}
            >
              {t("cancel")}
            </button>
            <button className="primary-button">{t("move")}</button>
          </form>
        </dialog>
      )}
    </>
  );
}
