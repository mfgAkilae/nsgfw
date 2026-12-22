import { EditWarning } from "./EditWarning.js";
import { GridObjectPicker, type ReferenceCell } from "./GridObjectPicker.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ClientSideRowModelModule,
  ColumnApiModule,
  createGrid,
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
  type ICellRendererParams,
  type RowDragEvent,
} from "ag-grid-community";
import { AG_GRID_LOCALE_DE_DE } from "@ag-grid-community/locale";
import { useIntl } from "react-intl";
import type { FolderAction, FolderTarget } from "./rule-api.js";
import type { Rule } from "@nsgfw/model";
import { useText } from "./Console.js";
import { columns, type GridControls } from "./RuleGridColumns.js";
import {
  filters,
  matches,
  tableRows,
  type RuleFilter,
  type TableRow,
  type GridRow,
} from "./rule-table-rows.js";

ModuleRegistry.registerModules([
  ClientSideRowModelModule,
  ColumnApiModule,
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

function dropSide(e: RowDragEvent<GridRow>) {
  return e.y < (e.overNode?.rowTop ?? 0) + (e.overNode?.rowHeight ?? 52) / 2
    ? "before"
    : "after";
}

export function RuleGrid(
  props: GridControls & {
    busy: boolean;
    update: (data: GridControls["data"]) => void;
    create: (after?: string) => void;
    folderAction: (action: FolderAction) => void;
    initialQuery?: string | undefined;
  },
) {
  const intl = useIntl(),
    t = useText();
  const host = useRef<HTMLDivElement>(null),
    api = useRef<GridApi<GridRow> | undefined>(undefined);
  const previous = useRef(new Map<string, TableRow>());
  const current = useRef(props);
  const editedCell = useRef<{ ruleId: string; column: string } | null>(null);
  const [focusedRule, setFocusedRule] = useState<string>();
  const [query, setQuery] = useState(props.initialQuery ?? ""),
    [active, setActive] = useState(new Set<RuleFilter>());
  const [objectFilter, setObjectFilter] = useState<string | undefined>();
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
    const table = createGrid<GridRow>(host.current, {
      theme,
      rowHeight: 52,
      animateRows: false,
      enableBrowserTooltips: true,
      readOnlyEdit: true,
      onCellFocused: (event) => {
        setFocusedRule(
          event.rowIndex === null
            ? undefined
            : event.api.getDisplayedRowAtIndex(event.rowIndex)?.data?.rule?.id,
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
          isRowSelectable: (row) => !!row.data?.rule,
        },
      }),
      rowClassRules: {
        "flow-deny": (p) => p.data?.rule?.action === "deny",
        "flow-allow": (p) => p.data?.rule?.action === "allow",
        "rule-disabled": (p) => p.data?.rule?.enabled === false,
      },
      getRowId: ({ data }) =>
        data.folder ? "folder:" + data.folder.id : data.rule.id,
      isFullWidthRow: ({ rowNode }) => !!rowNode.data?.folder,
      fullWidthCellRenderer: ({
        data,
        registerRowDragger,
      }: ICellRendererParams<GridRow>) => {
        if (!data?.folder) return "";
        const { folder, closed, members } = data;
        const text = (id: Parameters<typeof t>[0]) =>
          intl.formatMessage({ id });
        const row = document.createElement("div");
        row.className = "rule-folder";
        function control(label: string, caption: string, click: () => void) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "basic-button";
          button.ariaLabel = label + " · " + folder.name;
          button.title = label;
          button.textContent = caption;
          button.onclick = click;
          row.append(button);
          return button;
        }
        if (!current.current.readOnly) {
          const grip = document.createElement("span");
          grip.className = "folder-grip";
          grip.textContent = "⠿";
          grip.ariaHidden = "true";
          row.append(grip);
          registerRowDragger(grip);
        }
        const toggle = control(
          text(closed ? "openFolder" : "closeFolder"),
          (closed ? "▸ " : "▾ ") + folder.name,
          () => {
            current.current.folderAction({
              action: "view",
              id: folder.id,
              closed: !closed,
            });
          },
        );
        toggle.ariaExpanded = String(!closed);
        const stats = document.createElement("span");
        stats.textContent = intl.formatMessage(
          { id: "folderCounts" },
          {
            count: members.length,
            allow: members.filter((m) => m.rule.action === "allow").length,
            deny: members.filter((m) => m.rule.action === "deny").length,
            changed: members.filter((m) => m.changed).length,
            flagged: members.filter(
              (m) => m.rule.expiryDate || m.throughChangeSet,
            ).length,
          },
        );
        row.append(stats);
        if (!current.current.readOnly) {
          control(text("renameFolder"), text("renameFolder"), () => {
            const input = document.createElement("input");
            input.value = folder.name;
            input.maxLength = 256;
            input.ariaLabel = text("folderName");
            const form = document.createElement("form");
            form.append(input);
            form.onsubmit = (event) => {
              event.preventDefault();
              current.current.folderAction({
                action: "rename",
                id: folder.id,
                name: input.value,
              });
            };
            form.onkeydown = (event) => {
              event.stopPropagation();
              if (event.key === "Escape") form.replaceWith(toggle);
            };
            input.onblur = () => {
              form.replaceWith(toggle);
            };
            toggle.replaceWith(form);
            input.focus();
            input.select();
          });
          control(text("removeFolder"), text("removeFolder"), () => {
            current.current.folderAction({ action: "remove", id: folder.id });
          });
        }
        return row;
      },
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
      onSelectionChanged: (e) => {
        setSelected(
          e.api.getSelectedRows().flatMap((r) => (r.rule ? [r.rule.id] : [])),
        );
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
        const target = e.overNode?.data,
          dragged = e.node.data;
        if (!target || !dragged || e.api.getColumnState().some((c) => c.sort))
          return;
        const controls = current.current;
        const ids = e.node.isSelected()
          ? e.api.getSelectedRows().flatMap((r) => (r.rule ? [r.rule.id] : []))
          : dragged.rule
            ? [dragged.rule.id]
            : [];
        const asTarget = (row: GridRow): FolderTarget =>
          row.folder
            ? { kind: "folder", id: row.folder.id }
            : { kind: "rule", id: row.rule.id };
        if (dragged.folder) {
          if (
            target.folder?.id === dragged.folder.id ||
            (target.rule &&
              controls.data.ruleFolders?.[target.rule.id] === dragged.folder.id)
          )
            return;
          let before: FolderTarget | undefined = asTarget(target);
          if (dropSide(e) === "after") {
            const folderId =
              target.folder?.id ??
              (target.rule && controls.data.ruleFolders?.[target.rule.id]);
            before = undefined;
            for (
              let i = e.overIndex + 1;
              i < e.api.getDisplayedRowCount();
              i++
            ) {
              const next = e.api.getDisplayedRowAtIndex(i)?.data;
              if (
                !next ||
                (folderId &&
                  next.rule &&
                  controls.data.ruleFolders?.[next.rule.id] === folderId)
              )
                continue;
              before = asTarget(next);
              break;
            }
          }
          if (before?.kind === "folder" && before.id === dragged.folder.id)
            return;
          controls.folderAction({
            action: "move",
            id: dragged.folder.id,
            ...(before && { before }),
          });
        } else if (target.folder) {
          controls.folderAction({
            action: "place",
            ids,
            folderId: target.folder.id,
          });
        } else if (!ids.includes(target.rule.id)) {
          const side = dropSide(e);
          const targetId = target.rule.id;
          const folderId = controls.data.ruleFolders?.[targetId];
          if (folderId) {
            const { rules, ruleFolders } = controls.data;
            // The dragged Rules leave their places, so none can be the anchor.
            const next = rules
              .slice(rules.findIndex((rule) => rule.id === targetId) + 1)
              .find(
                (rule) =>
                  ruleFolders?.[rule.id] === folderId && !ids.includes(rule.id),
              );
            const before =
              side === "before"
                ? asTarget(target)
                : next && { kind: "rule" as const, id: next.id };
            controls.folderAction({
              action: "place",
              ids,
              folderId,
              ...(before && { before }),
            });
          } else {
            controls.action({
              verb: "move",
              ids,
              target: target.rule.id,
              side,
            });
          }
        }
      },
      onCellContextMenu: (e) => {
        const event = e.event;
        if (
          current.current.readOnly ||
          !e.data?.rule ||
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
        if (!e.data.rule || e.newValue === e.oldValue) return;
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
    const matching = new Set(
      model.rows
        .filter((row) =>
          matches(row, query.trim().toLocaleLowerCase(), active, objectFilter),
        )
        .map((row) => row.rule.id),
    );
    const filtering = !!(query.trim() || active.size || objectFilter);
    const folders = sorted ? [] : (props.data.folders ?? []);
    const folderAt = new Map(
      folders.map((folder) => [folder.position, folder]),
    );
    const groups = new Map<string, TableRow[]>();
    const matchingFolders = new Set<string>();
    for (const row of model.rows) {
      const id = props.data.ruleFolders?.[row.rule.id];
      if (!id) continue;
      if (matching.has(row.rule.id)) matchingFolders.add(id);
      const group = groups.get(id) ?? [];
      group.push(row);
      groups.set(id, group);
    }
    const closed = new Set(props.data.closedFolders);
    const rows: GridRow[] = [];
    let ruleIndex = 0;
    for (let i = 0; i < model.rows.length + folders.length; i++) {
      const folder = folderAt.get(i);
      if (folder) {
        const members = groups.get(folder.id) ?? [];
        if (matchingFolders.has(folder.id) || !filtering)
          rows.push({ folder, members, closed: closed.has(folder.id) });
        continue;
      }
      const row = model.rows[ruleIndex++];
      if (
        row &&
        matching.has(row.rule.id) &&
        (sorted || !closed.has(props.data.ruleFolders?.[row.rule.id] ?? ""))
      )
        rows.push(row);
    }
    api.current?.setGridOption("rowData", rows);
    setVisible(matching.size);
    const grid = api.current;
    const affected = grid
      ?.getRenderedNodes()
      .filter(
        (n) =>
          n.data?.rule &&
          old.has(n.data.rule.id) &&
          old.get(n.data.rule.id) !== n.data,
      );
    if (affected?.length)
      grid?.refreshCells({ rowNodes: affected, force: true });
    setCounts(model.counts);
  }, [props.data, intl, props.readOnly, sorted, query, active, objectFilter]);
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
  function folderPicker(getIds: () => string[]) {
    return (
      !sorted &&
      (props.data.folders?.length ?? 0) > 0 && (
        <select
          aria-label={t("moveToFolder")}
          defaultValue=""
          onChange={(event) => {
            const id = event.target.value;
            if (!id) return;
            props.folderAction({
              action: "place",
              folderId: id === "outside" ? null : id,
              ids: getIds(),
            });
            event.target.value = "";
            setMenu(null);
          }}
        >
          <option value="" disabled>
            {t("moveToFolder")}
          </option>
          <option value="outside">{t("outsideFolders")}</option>
          {props.data.folders?.map((folder) => (
            <option key={folder.id} value={folder.id}>
              {folder.name}
            </option>
          ))}
        </select>
      )
    );
  }
  return (
    <>
      {!props.readOnly && focusedRule && (
        <EditWarning kind="rule" id={focusedRule} />
      )}
      <div className="rules-toolbar table-search">
        {!props.readOnly && !sorted && (
          <button
            className="basic-button"
            onClick={() => {
              const name = window.prompt(t("folderName"));
              if (name?.trim()) props.folderAction({ action: "create", name });
            }}
          >
            {t("createFolder")}
          </button>
        )}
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
            {folderPicker(
              () =>
                api.current
                  ?.getSelectedRows()
                  .flatMap((row) => (row.rule ? [row.rule.id] : [])) ?? [],
            )}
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
          {folderPicker(() => [menu.rule.id])}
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
