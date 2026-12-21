import { documentChange, stopEditorMouseEvent, ownerWindow, shadowHost } from "./pmHelpers";
import { numberColumns, OBJECT } from "./tableNumbers";
import { makeGutterSvg } from "./blockControls";
import {
  MENU_ACTIVE_OPTION,
  MENU_ENTER,
  MENU_FRAME,
  MENU_ICON,
  MENU_LABEL,
  MENU_ROW,
  MENU_ROW_TONE,
  MENU_SEPARATOR_LINE,
  MENU_SHORTCUT,
  menuEnterFrom,
  movedPointer,
  moveInMenu,
  revealMenuRow,
} from "../ui/Menu";
import { shortcutHint } from "../../shortcuts/shortcutRegistry";
import { listenForDismiss } from "../ui/useDismiss";
// Table row, column, and header controls: hover handles, "+" strips on the
// right and bottom edges, and menus layered on TableKit's existing commands.
// TableKit ships every command already; this file is only the missing UI.
// Hovering a cell reveals exactly one handle for its column and one for its
// row. Dragging a handle reorders. Row boundaries expose a separate resize
// affordance so reorder and resize remain distinct gestures.
//
// Only what survives a Markdown round-trip gets UI. GFM tables express
// per-column alignment in the delimiter row (`:---`, `:---:`, `---:`) but not
// merged cells, so there is alignment UI and deliberately no merge or split
// UI. Alignment lives on the standard `align` cell attr that
// @tiptap/extension-table already serializes to and parses from the
// delimiter row, so the round-trip needs no custom serializer.
//
// Each grip is a ProseMirror decoration widget nested inside its cell
// (first-row cell for a column grip, first cell of the row for a row grip)
// and drawn in the table's outer margin with negative CSS offsets, so it
// never overlaps or reflows cell text. Keep the widget inside the cell. During
// a column-resize drag, prosemirror-tables changes cell widths on the DOM
// and dispatches no transaction until mouseup (see its columnresizing.ts). A
// nested widget follows the resized cell through CSS layout. A JS-measured
// overlay driven by `docChanged` or ResizeObserver would lag until the drag
// ends.

import { Fragment, Node as PMNode } from "@tiptap/pm/model";
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  cellAround,
  CellSelection,
  columnResizingPluginKey,
  deleteColumn,
  deleteRow,
  moveTableColumn,
  moveTableRow,
  TableMap,
  toggleHeaderRow,
} from "@tiptap/pm/tables";
import { Mapping } from "@tiptap/pm/transform";
import { evenOutTable, isUnevenTable } from "@dohc/ydoc-projection/body-sequence-tables";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

const tableControlsKey = new PluginKey("dohc-table-controls");
let nextTableControlsInstanceId = 0;

// Grips sit 13px out with an 8px pill; 18px covers that chrome (and the
// 15px append strips) while the pointer crosses the table-edge gap.
const GRIP_MARGIN = 18;
const MIN_ROW_HEIGHT = 36;

type TableCommand = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean;

const TABLE_MENU_ICONS = {
  "column-left": '<path d="M3 19V5"/><path d="m13 6-6 6 6 6"/><path d="M7 12h14"/>',
  "column-right": '<path d="M17 12H3"/><path d="m11 18 6-6-6-6"/><path d="M21 5v14"/>',
  "row-above": '<path d="M5 3h14"/><path d="m18 13-6-6-6 6"/><path d="M12 7v14"/>',
  "row-below": '<path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>',
  "align-left": '<path d="M21 5H3"/><path d="M15 12H3"/><path d="M17 19H3"/>',
  "align-center": '<path d="M21 5H3"/><path d="M17 12H7"/><path d="M19 19H5"/>',
  "align-right": '<path d="M21 5H3"/><path d="M21 12H9"/><path d="M21 19H7"/>',
  duplicate:
    '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  "header-row": '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/>',
  "even-out":
    '<path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  delete:
    '<path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
};
const CHECK_ICON = '<path d="M20 6 9 17l-5-5"/>';

type GripMenuItem = {
  label: string;
  icon: keyof typeof TABLE_MENU_ICONS;
  role?: "menuitemradio" | "menuitemcheckbox";
  checked?: boolean;
  destructive?: boolean;
  separatorBefore?: boolean;
  run: (view: EditorView) => void;
};

type TableBand = "column" | "row";
type TableMenuPlacement = TableBand | "table";
type TableDropSide = "before" | "after";

type TableDropTarget = {
  index: number;
  side: TableDropSide;
  destination: number;
  bandElement: HTMLElement;
};

type TableDragState = {
  band: TableBand;
  index: number;
  cellPos: number;
  tableElement: HTMLTableElement;
  sourceButton: HTMLButtonElement;
  scrollContainer: HTMLElement | null;
  preview: HTMLElement;
  indicator: HTMLElement;
  dropTarget?: TableDropTarget;
};

type TableRowResizeState = {
  rowPos: number;
  rowIndex: number;
  rowElement: HTMLTableRowElement;
  tableElement: HTMLTableElement;
  handle: HTMLButtonElement;
  pointerId: number;
  startY: number;
  startHeight: number;
  currentHeight: number;
  originalInlineHeight: string;
};

type TableControlsRuntime = {
  instanceId: number;
  activeDrag: TableDragState | null;
  activeRowResize: TableRowResizeState | null;
  cancelPointer: (() => void) | null;
  closeMenu: (() => void) | null;
  menuAnchor: HTMLElement | null;
  menuSerial: number;
};

function createTableControlsRuntime(): TableControlsRuntime {
  return {
    instanceId: nextTableControlsInstanceId++,
    activeDrag: null,
    activeRowResize: null,
    cancelPointer: null,
    closeMenu: null,
    menuAnchor: null,
    menuSerial: 0,
  };
}

// Tiptap's table view puts back each column that has a saved width, but a
// column without one keeps the width the resize preview gave it.
function clearColumnResizePreview(view: EditorView): void {
  view.state.doc.descendants((node, pos) => {
    if (node.type.spec.tableRole !== "table") return !node.isTextblock;
    const dom = view.nodeDOM(pos) as HTMLElement | null;
    const columns = dom?.querySelectorAll<HTMLTableColElement>("colgroup > col");
    let column = 0;
    node.firstChild?.forEach((cell) => {
      for (let index = 0; index < cell.attrs.colspan; index++, column++) {
        if (!cell.attrs.colwidth?.[index]) columns?.[column]?.style.removeProperty("width");
      }
    });
    return false;
  });
}

const suppressTableGripClickUntil = new WeakMap<HTMLButtonElement, number>();

type RectLike = Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width" | "height">;

export function resolveTableMenuPosition({
  anchorRect,
  placement,
  viewportWidth,
  viewportHeight,
  menuWidth = 220,
  menuHeight,
  margin = 8,
  gap = 8,
}: {
  anchorRect: RectLike;
  placement: TableMenuPlacement;
  viewportWidth: number;
  viewportHeight: number;
  menuWidth?: number;
  menuHeight: number;
  margin?: number;
  gap?: number;
}): { x: number; y: number } {
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), Math.max(min, max));

  if (placement === "row") {
    const right = anchorRect.right + gap;
    const left = anchorRect.left - menuWidth - gap;
    const x = right + menuWidth <= viewportWidth - margin ? right : left;
    return {
      x: clamp(x, margin, viewportWidth - menuWidth - margin),
      y: clamp(
        anchorRect.top + anchorRect.height / 2 - menuHeight / 2,
        margin,
        viewportHeight - menuHeight - margin,
      ),
    };
  }

  const below = anchorRect.bottom + gap;
  const above = anchorRect.top - menuHeight - gap;
  return {
    x: clamp(
      anchorRect.left + anchorRect.width / 2 - menuWidth / 2,
      margin,
      viewportWidth - menuWidth - margin,
    ),
    y: clamp(
      below + menuHeight <= viewportHeight - margin ? below : above,
      margin,
      viewportHeight - menuHeight - margin,
    ),
  };
}

export function resolveTableDropDestination({
  sourceIndex,
  targetIndex,
  side,
  bandCount,
}: {
  sourceIndex: number;
  targetIndex: number;
  side: TableDropSide;
  bandCount: number;
}): number {
  // Convert the visual boundary (before/after the hovered band) into the
  // final zero-based index after the source band has been removed.
  const boundary = targetIndex + (side === "after" ? 1 : 0);
  const destination = boundary - (sourceIndex < boundary ? 1 : 0);
  return Math.max(0, Math.min(destination, bandCount - 1));
}

function stopPropagation(event: Event): void {
  event.stopPropagation();
}

function runTableCommand(view: EditorView, command: TableCommand): boolean {
  if (view.editable === false) return false;
  const changed = command(view.state, view.dispatch);
  view.focus();
  return changed;
}

function deleteSelectedTableBand(view: EditorView): boolean {
  if (view.editable === false) return false;
  const { selection } = view.state;
  if (!(selection instanceof CellSelection)) return false;

  const command = selection.isRowSelection()
    ? deleteRow
    : selection.isColSelection()
      ? deleteColumn
      : null;
  if (!command || !command(view.state, view.dispatch)) return false;

  view.focus();
  return true;
}

function selectColumn(view: EditorView, cellPos: number): void {
  if (view.editable === false) return;
  const $cell = view.state.doc.resolve(cellPos);
  view.dispatch(view.state.tr.setSelection(CellSelection.colSelection($cell)));
}

function selectRow(view: EditorView, cellPos: number): void {
  if (view.editable === false) return;
  const $cell = view.state.doc.resolve(cellPos);
  view.dispatch(view.state.tr.setSelection(CellSelection.rowSelection($cell)));
}

function focusCell(view: EditorView, cellPos: number): void {
  if (view.editable === false) return;
  const $pos = view.state.doc.resolve(cellPos + 1);
  view.dispatch(view.state.tr.setSelection(TextSelection.near($pos)));
}

function setTableRowHeight(view: EditorView, rowPos: number, height: number | null): void {
  if (view.editable === false) return;
  const row = view.state.doc.nodeAt(rowPos);
  if (!row || row.type.name !== "tableRow") return;
  const normalized = height === null ? null : Math.max(MIN_ROW_HEIGHT, Math.round(height));
  const current = Number(row.attrs.height);
  if (
    (normalized === null && row.attrs.height == null) ||
    (normalized !== null && Number.isFinite(current) && current === normalized)
  ) {
    return;
  }
  view.dispatch(
    view.state.tr.setNodeMarkup(rowPos, undefined, {
      ...row.attrs,
      height: normalized,
    }),
  );
}

function tableAtCellPos(doc: PMNode, cellPos: number): { node: PMNode; pos: number } | null {
  const $cell = doc.resolve(cellPos);
  for (let depth = $cell.depth; depth > 0; depth -= 1) {
    if ($cell.node(depth).type.name === "table") {
      return { node: $cell.node(depth), pos: $cell.before(depth) };
    }
  }
  return null;
}

// Where `pos`, inside a table, lands after the note changes from `before` to
// `doc`, or null when the change touched that table. A synced change replaces
// the whole document, so its own mapping loses every position; comparing the
// two documents finds the table unchanged.
function positionInUnchangedTable(before: PMNode, doc: PMNode, pos: number): number | null {
  const { range, mapping } = documentChange(before, doc);
  if (!range) return pos;
  const table = tableAtCellPos(before, pos);
  if (!table) return null;
  const unchanged = table.pos + table.node.nodeSize <= range.from || table.pos >= range.toBefore;
  return unchanged ? mapping.map(pos) : null;
}

// A row or column drag and a row resize hold positions in their table. After
// a change elsewhere in the note, moves them with the table and reports that
// the gesture can go on. A gesture that hasn't started dragging reads its
// positions when it starts.
function followTableGesture(runtime: TableControlsRuntime, before: PMNode, doc: PMNode): boolean {
  const drag = runtime.activeDrag;
  const resize = runtime.activeRowResize;
  const held = drag?.cellPos ?? resize?.rowPos;
  if (held === undefined) return true;
  const moved = positionInUnchangedTable(before, doc, held);
  if (moved === null) return false;
  if (drag) drag.cellPos = moved;
  if (resize) resize.rowPos = moved;
  return true;
}

// prosemirror-tables maps a column resize's handle through each change, so a
// synced change loses it. While the column's table is unchanged, puts the
// handle back and keeps the resize going.
function followColumnResize(view: EditorView, prevState: EditorState): void {
  const resize = columnResizingPluginKey.getState(view.state);
  const handle = columnResizingPluginKey.getState(prevState)?.activeHandle ?? -1;
  if (!resize?.dragging || resize.activeHandle !== -1 || handle === -1) return;
  const moved = positionInUnchangedTable(prevState.doc, view.state.doc, handle);
  if (moved === null) return;
  // Setting the handle ends the resize, so the resize goes on in a second step.
  view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setHandle: moved }));
  view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setDragging: resize.dragging }));
}

function setTableRowHeights(
  view: EditorView,
  tablePos: number,
  heights: Array<number | null>,
): void {
  const table = view.state.doc.nodeAt(tablePos);
  if (!table || table.type.name !== "table") return;
  const tr = view.state.tr;
  let rowPos = tablePos + 1;
  for (let index = 0; index < table.childCount; index += 1) {
    const row = tr.doc.nodeAt(rowPos);
    if (!row || row.type.name !== "tableRow") return;
    const height = heights[index] ?? null;
    if (row.attrs.height !== height) {
      tr.setNodeMarkup(rowPos, undefined, { ...row.attrs, height });
    }
    rowPos += row.nodeSize;
  }
  if (tr.docChanged) view.dispatch(tr);
}

// Per-column GFM alignment. The value is written to the standard `align`
// cell attr (TableKit's tableCell/tableHeader) on every cell in the column,
// which @tiptap/extension-table serializes to the delimiter row (`:---`,
// `:---:`, `---:`) and parses back losslessly — so this survives the markdown
// round-trip with no custom serializer. Setting it on the whole column keeps
// the delimiter deterministic and the on-screen CSS `text-align` consistent
// across the column. Driven off a fresh colSelection rather than the current
// selection, so it works no matter what is selected when the menu item runs.
type CellAlign = "left" | "center" | "right";

function setColumnAlign(view: EditorView, cellPos: number, align: CellAlign): void {
  if (view.editable === false) return;
  const { state } = view;
  const $cell = state.doc.resolve(cellPos);
  const selection = CellSelection.colSelection($cell);
  let tr = state.tr;
  selection.forEachCell((cell, pos) => {
    if (cell.attrs.align !== align) tr = tr.setNodeMarkup(pos, undefined, { ...cell.attrs, align });
  });
  if (tr.docChanged) view.dispatch(tr);
  view.focus();
}

// Duplicate the row containing `cellPos`, inserting the copy right below.
// Pasted/imported rowspans follow prosemirror-tables' addRowAfter boundary
// rule: a cell whose span crosses the insertion boundary is widened by one
// row, so the duplicate shares the merged cell spreadsheet-style. A cell
// whose span ends at the duplicated row is copied with rowspan normalized to
// one — neighboring-row geometry never changes and no fixTables repair is
// needed. Header cells are duplicated as BODY cells: GFM expresses exactly
// one header row, so a second `th` row would not survive the markdown
// round-trip (see the file-top caveat). This matches Notion, where
// duplicating the header yields a normal row.
function duplicateRow(view: EditorView, cellPos: number): void {
  if (view.editable === false) return;
  const { state } = view;
  const $cell = state.doc.resolve(cellPos);
  const table = $cell.node(-1);
  const tableStart = $cell.start(-1);
  const map = TableMap.get(table);
  const { top: r } = map.findCell(cellPos - tableStart);
  const rowNode = table.child(r);
  const cellType = state.schema.nodes.tableCell;
  const cells: PMNode[] = [];
  const seen = new Set<number>();
  let tr = state.tr;
  for (let col = 0; col < map.width; col += 1) {
    const offset = map.map[r * map.width + col];
    if (seen.has(offset)) continue;
    seen.add(offset);
    const cell = table.nodeAt(offset);
    if (!cell) continue;
    if (map.findCell(offset).bottom - 1 > r) {
      tr = tr.setNodeMarkup(tableStart + offset, undefined, {
        ...cell.attrs,
        rowspan: cell.attrs.rowspan + 1,
      });
      continue;
    }
    const copyType = cell.type.name === "tableHeader" && cellType ? cellType : cell.type;
    cells.push(copyType.create({ ...cell.attrs, rowspan: 1 }, cell.content, cell.marks));
  }

  let insertPos = tableStart;
  for (let row = 0; row <= r; row += 1) {
    insertPos += table.child(row).nodeSize;
  }
  tr = tr.insert(insertPos, rowNode.copy(Fragment.from(cells)));
  if (tr.docChanged) view.dispatch(tr);
  view.focus();
}

function duplicateColumn(view: EditorView, cellPos: number): void {
  if (view.editable === false) return;
  const { state } = view;
  const $cell = state.doc.resolve(cellPos);
  const table = $cell.node(-1);
  const tableStart = $cell.start(-1);
  const map = TableMap.get(table);
  const { left: col } = map.findCell(cellPos - tableStart);
  let tr = state.tr;
  const seen = new Set<number>();
  for (let row = map.height - 1; row >= 0; row -= 1) {
    const offset = map.map[row * map.width + col];
    if (seen.has(offset)) continue;
    seen.add(offset);
    const cell = table.nodeAt(offset);
    if (!cell) continue;
    if (cell.attrs.colspan > 1) {
      const { left } = map.findCell(offset);
      const colwidth = cell.attrs.colwidth as number[] | null;
      const i = col - left;
      const nextColwidth = colwidth
        ? [...colwidth.slice(0, i + 1), colwidth[i], ...colwidth.slice(i + 1)]
        : null;
      tr = tr.setNodeMarkup(tableStart + offset, undefined, {
        ...cell.attrs,
        colspan: cell.attrs.colspan + 1,
        colwidth: nextColwidth,
      });
    } else {
      tr = tr.insert(tableStart + offset + cell.nodeSize, cell.copy(cell.content));
    }
  }
  if (tr.docChanged) view.dispatch(tr);
  view.focus();
}

function appendColumn(view: EditorView, lastColCellPos: number): void {
  if (view.editable === false) return;
  const $cell = view.state.doc.resolve(lastColCellPos);
  view.dispatch(view.state.tr.setSelection(CellSelection.colSelection($cell)));
  addColumnAfter(view.state, view.dispatch);
  view.focus();
}

function appendRow(view: EditorView, lastRowCellPos: number): void {
  if (view.editable === false) return;
  const $cell = view.state.doc.resolve(lastRowCellPos);
  view.dispatch(view.state.tr.setSelection(CellSelection.rowSelection($cell)));
  addRowAfter(view.state, view.dispatch);
  view.focus();
}

const DANGER = { destructive: true, separatorBefore: true };
const command = (run: TableCommand) => (view: EditorView) => runTableCommand(view, run);

function item(
  label: string,
  icon: keyof typeof TABLE_MENU_ICONS,
  run: GripMenuItem["run"],
  more?: Partial<GripMenuItem>,
): GripMenuItem {
  return { label, icon, run, ...more };
}

function columnMenuItems(state: EditorState, cellPos: number): GripMenuItem[] {
  const aligns = new Set<unknown>();
  CellSelection.colSelection(state.doc.resolve(cellPos)).forEachCell((cell) =>
    aligns.add(cell.attrs.align),
  );
  const align = (to: CellAlign, label: string, more?: Partial<GripMenuItem>) =>
    item(label, `align-${to}`, (view) => setColumnAlign(view, cellPos, to), {
      role: "menuitemradio",
      checked: aligns.size === 1 && aligns.has(to),
      ...more,
    });
  return [
    item("Insert column left", "column-left", command(addColumnBefore)),
    item("Insert column right", "column-right", command(addColumnAfter)),
    align("left", "Align left", { separatorBefore: true }),
    align("center", "Align center"),
    align("right", "Align right"),
    item("Duplicate column", "duplicate", (view) => duplicateColumn(view, cellPos)),
    item("Delete column", "delete", command(deleteColumn), DANGER),
  ];
}

function rowMenuItems(cellPos: number): GripMenuItem[] {
  return [
    item("Insert row above", "row-above", command(addRowBefore)),
    item("Insert row below", "row-below", command(addRowAfter)),
    item("Duplicate row", "duplicate", (view) => duplicateRow(view, cellPos)),
    item("Delete row", "delete", command(deleteRow), DANGER),
  ];
}

function tableMenuItems(tablePos: number, table: PMNode): GripMenuItem[] {
  const header = table.firstChild?.children.some(
    (cell) => cell.type.spec.tableRole === "header_cell",
  );
  return [
    isUnevenTable(table)
      ? item("Even out table", "even-out", command(evenOutTable(tablePos)))
      : item("Header row", "header-row", command(toggleHeaderRow), {
          role: "menuitemcheckbox",
          checked: !!header,
        }),
    item("Delete table", "delete", command(deleteTableAt(tablePos)), DANGER),
  ];
}

function deleteTableAt(tablePos: number): TableCommand {
  return (state, dispatch) => {
    const table = state.doc.nodeAt(tablePos);
    if (table?.type.spec.tableRole !== "table") return false;
    dispatch?.(state.tr.delete(tablePos, tablePos + table.nodeSize).scrollIntoView());
    return true;
  };
}

/** What draws a grip menu row; what it does stays with the menu. */
export type TableMenuRow = Pick<
  GripMenuItem,
  "label" | "icon" | "role" | "checked" | "destructive" | "separatorBefore"
>;

/**
 * A grip menu's list and rows, drawn from the Menu part's recipe. ProseMirror
 * owns the grips, so this is built from the DOM, not the Menu component.
 * Exported for the states page, which draws it without an editor.
 */
export function buildTableMenu(
  ownerDocument: Document,
  rows: readonly TableMenuRow[],
  menuId: string,
): { menu: HTMLElement; buttons: HTMLButtonElement[] } {
  const menu = ownerDocument.createElement("div");
  // The frame holds focus for its rows, and the active row draws the focus
  // outline, so the frame draws none of its own.
  menu.className = `dohc-table-menu ${MENU_FRAME} outline-none`;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Table controls");
  menu.tabIndex = -1;
  menu.id = menuId;
  const buttons = rows.map((row, index) => {
    if (row.separatorBefore) {
      const line = ownerDocument.createElement("div");
      line.setAttribute("role", "separator");
      line.className = MENU_SEPARATOR_LINE;
      menu.appendChild(line);
    }
    const button = ownerDocument.createElement("button");
    button.type = "button";
    button.id = `${menuId}-item-${index}`;
    button.tabIndex = -1;
    button.setAttribute("role", row.role ?? "menuitem");
    if (row.role) button.setAttribute("aria-checked", String(!!row.checked));
    button.className = `dohc-table-menu__item ${MENU_ROW} ${MENU_ACTIVE_OPTION} ${
      row.destructive
        ? MENU_ROW_TONE.danger
        : row.checked
          ? MENU_ROW_TONE.current
          : `${MENU_ROW_TONE.rest} data-active:text-ink`
    }`;
    const icon = ownerDocument.createElement("span");
    icon.className = `${MENU_ICON} ${row.destructive ? "" : "text-subtle"}`;
    icon.appendChild(makeGutterSvg(TABLE_MENU_ICONS[row.icon], 14));
    const label = ownerDocument.createElement("span");
    label.className = MENU_LABEL;
    label.textContent = row.label;
    button.append(icon, label);
    if (row.checked) {
      const check = makeGutterSvg(CHECK_ICON);
      check.classList.add("shrink-0", "text-accent");
      button.appendChild(check);
    }
    if (row.destructive) {
      // Delete and Backspace run the destructive row from anywhere in the
      // menu; the chip shows the one this keyboard labels.
      const { label: keyLabel, keys } = shortcutHint("menu-delete", window.dohcDesktop?.platform);
      button.setAttribute("aria-keyshortcuts", keys);
      const shortcut = ownerDocument.createElement("span");
      shortcut.setAttribute("aria-hidden", "true");
      shortcut.className = MENU_SHORTCUT;
      shortcut.textContent = keyLabel;
      button.appendChild(shortcut);
    }
    menu.appendChild(button);
    return button;
  });
  return { menu, buttons };
}

// One grip menu per editor instance. It closes by the Menu part's rule
// (listenForDismiss) and moves by its keys (moveInMenu). Focus stays on the
// frame and aria-activedescendant names the active row, which takes the
// selected fill whichever of the keyboard or the pointer moved it there.
function openGripMenu(
  runtime: TableControlsRuntime,
  view: EditorView,
  anchor: HTMLElement,
  items: GripMenuItem[],
  placement: TableMenuPlacement,
): void {
  // The grip of the open menu closes it, like any trigger.
  if (runtime.closeMenu && runtime.menuAnchor === anchor) {
    runtime.closeMenu();
    anchor.focus({ preventScroll: true });
    return;
  }
  runtime.closeMenu?.();
  runtime.closeMenu = null;
  if (view.editable === false || items.length === 0) return;

  const ownerDocument = view.dom.ownerDocument;
  const hostWindow = ownerWindow(view.dom);
  const menuHost = shadowHost(view);
  const menuId = `dohc-table-menu-${runtime.instanceId}-${runtime.menuSerial++}`;
  const { menu, buttons } = buildTableMenu(ownerDocument, items, menuId);
  const menuMaxHeight = Math.max(80, Math.min(280, hostWindow.innerHeight - 16));
  menu.style.maxHeight = `${menuMaxHeight}px`;
  menu.style.visibility = "hidden";

  let selected = Math.max(
    0,
    items.findIndex((item) => item.checked),
  );
  const labels = items.map((item) => item.label);
  const highlight = () => {
    buttons.forEach((button, index) => button.toggleAttribute("data-active", index === selected));
    const activeButton = buttons[selected];
    if (activeButton) menu.setAttribute("aria-activedescendant", activeButton.id);
    revealMenuRow(menu, activeButton);
  };

  // Focus goes back to the grip first, as the Menu part does, and the
  // command then moves it into the document.
  const runItem = (index: number) => {
    const item = items[index];
    close();
    anchor.focus({ preventScroll: true });
    item?.run(view);
  };

  buttons.forEach((button, index) => {
    button.addEventListener("mousedown", (event) => event.preventDefault());
    // Only a pointer that moves picks the active row, so a menu that opens
    // under a still pointer keeps the row it opened on.
    button.addEventListener("mousemove", (event) => {
      if (!movedPointer(event) || selected === index) return;
      selected = index;
      highlight();
    });
    button.addEventListener("click", (event) => {
      stopEditorMouseEvent(event);
      runItem(index);
    });
  });
  highlight();

  function onKeyDown(event: KeyboardEvent): void {
    const next = moveInMenu(event, selected, labels);
    if (next !== null) {
      event.preventDefault();
      selected = next;
      highlight();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      runItem(selected);
    } else if (event.key === "Backspace" || event.key === "Delete") {
      const deleteIndex = items.findIndex((item) => item.destructive);
      if (deleteIndex >= 0) {
        event.preventDefault();
        runItem(deleteIndex);
      }
    } else if (event.key === "Escape") {
      // One Escape closes one surface.
      event.preventDefault();
      event.stopPropagation();
      close();
      anchor.focus({ preventScroll: true });
    } else if (event.key === "Tab") {
      // From the grip, the key moves on to the control after it.
      anchor.focus({ preventScroll: true });
      close();
    }
  }

  let entered = false;
  function reposition(): void {
    const anchorRect = anchor.getBoundingClientRect();
    const measured = menu.getBoundingClientRect();
    // jsdom has no layout and returns zero. The estimate also prevents a
    // one-frame jump in a very slow renderer before the first measurement.
    const menuHeight = Math.min(menuMaxHeight, measured.height || items.length * 28 + 10);
    const position = resolveTableMenuPosition({
      anchorRect,
      placement,
      viewportWidth: hostWindow.innerWidth,
      viewportHeight: hostWindow.innerHeight,
      menuHeight,
    });
    menu.style.left = `${position.x}px`;
    menu.style.top = `${position.y}px`;
    if (entered) return;
    // The list enters from its grip's side.
    entered = true;
    const side =
      placement === "row"
        ? position.x >= anchorRect.right
          ? "right"
          : "left"
        : position.y >= anchorRect.bottom
          ? "below"
          : "above";
    for (const [name, value] of Object.entries(menuEnterFrom(side))) {
      menu.style.setProperty(name, String(value));
    }
  }

  let closed = false;
  let stopDismiss = () => {};
  function close(): void {
    if (closed) return;
    closed = true;
    hostWindow.removeEventListener("keydown", onKeyDown, true);
    hostWindow.removeEventListener("resize", reposition);
    hostWindow.removeEventListener("scroll", reposition, true);
    stopDismiss();
    anchor.classList.remove("is-open");
    anchor.setAttribute("aria-expanded", "false");
    menu.remove();
    if (runtime.closeMenu === close) {
      runtime.closeMenu = null;
      runtime.menuAnchor = null;
    }
  }

  hostWindow.addEventListener("keydown", onKeyDown, true);
  hostWindow.addEventListener("resize", reposition);
  hostWindow.addEventListener("scroll", reposition, true);
  anchor.classList.add("is-open");
  anchor.setAttribute("aria-expanded", "true");
  menuHost.appendChild(menu);
  reposition();
  menu.style.removeProperty("visibility");
  menu.classList.add(MENU_ENTER);
  runtime.closeMenu = close;
  runtime.menuAnchor = anchor;
  menu.focus({ preventScroll: true });
  // Escape is answered above, with focus back on the grip. When the window
  // loses focus to another window, closing leaves focus on the page, so it
  // goes back to the grip, ready for the person's return. A click in an
  // embedded frame blurs the window too, but focus is in the frame then and
  // stays there, as useFocusReturn leaves it. A press or focus moving
  // elsewhere puts it where the person chose.
  stopDismiss = listenForDismiss({
    menu,
    trigger: () => anchor,
    onClose: (reason) => {
      close();
      if (reason !== "blur") return;
      const active = anchor.ownerDocument.activeElement;
      if (active === null || active === anchor.ownerDocument.body)
        anchor.focus({ preventScroll: true });
    },
  });
}

function clearTableDropTargetChrome(view: EditorView): void {
  view.dom
    .querySelectorAll<HTMLElement>(
      ".dohc-table-grip.is-drop-target, .dohc-table-drop-before, .dohc-table-drop-after",
    )
    .forEach((element) =>
      element.classList.remove("is-drop-target", "dohc-table-drop-before", "dohc-table-drop-after"),
    );
}

function clearTableDragChrome(view: EditorView): void {
  clearTableDropTargetChrome(view);
  view.dom
    .querySelectorAll<HTMLElement>(
      ".dohc-table-grip.is-dragging, .dohc-table-drag-source, table.is-reordering",
    )
    .forEach((element) =>
      element.classList.remove("is-dragging", "dohc-table-drag-source", "is-reordering"),
    );
}

function markTableBand(
  table: HTMLTableElement,
  band: TableBand,
  index: number,
  className: string,
): void {
  if (band === "row") {
    table.rows[index]?.classList.add(className);
    return;
  }
  Array.from(table.rows).forEach((row) => row.cells[index]?.classList.add(className));
}

// The live region an editor parks on its host. Keyed by view so the plugin's
// destroy can remove its own region instead of leaving one behind for screen
// readers to enumerate after the editor is gone.
const tableDragStatusNodes = new WeakMap<EditorView, HTMLElement>();

function announceTableDrag(view: EditorView, message: string): void {
  let status = tableDragStatusNodes.get(view);
  if (!status?.isConnected) {
    const ownerDocument = view.dom.ownerDocument;
    const host = shadowHost(view);
    status = ownerDocument.createElement("div");
    status.className = "dohc-table-drag-status";
    status.dataset.dohcTableDragStatus = "";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    host.appendChild(status);
    tableDragStatusNodes.set(view, status);
  }
  status.textContent = message;
}

function removeTableDragStatus(view: EditorView): void {
  tableDragStatusNodes.get(view)?.remove();
  tableDragStatusNodes.delete(view);
}

function createTableDragPreview(view: EditorView, band: TableBand, index: number): HTMLElement {
  const ownerDocument = view.dom.ownerDocument;
  const host = shadowHost(view);
  const preview = ownerDocument.createElement("div");
  preview.className = "dohc-table-drag-preview dohc-popover";
  preview.textContent = `⠿  ${band === "row" ? "Row" : "Column"} ${index + 1}`;
  host.appendChild(preview);
  return preview;
}

function createTableDropIndicator(view: EditorView, band: TableBand): HTMLElement {
  const ownerDocument = view.dom.ownerDocument;
  const host = shadowHost(view);
  const indicator = ownerDocument.createElement("div");
  indicator.className = `dohc-table-drop-indicator dohc-table-drop-indicator--${band}`;
  indicator.setAttribute("aria-hidden", "true");
  host.appendChild(indicator);
  return indicator;
}

function positionTableDragPreview(preview: HTMLElement, clientX: number, clientY: number): void {
  preview.style.transform = `translate3d(${clientX + 14}px, ${clientY + 14}px, 0)`;
}

function positionTableDropIndicator(drag: TableDragState, target: TableDropTarget): void {
  const tableRect = drag.tableElement.getBoundingClientRect();
  const targetRect = target.bandElement.getBoundingClientRect();
  const wrapperRect = drag.tableElement
    .closest<HTMLElement>(".tableWrapper")
    ?.getBoundingClientRect();
  const visibleLeft = Math.max(tableRect.left, wrapperRect?.left ?? tableRect.left);
  const visibleRight = Math.min(tableRect.right, wrapperRect?.right ?? tableRect.right);
  const visibleTop = Math.max(tableRect.top, wrapperRect?.top ?? tableRect.top);
  const visibleBottom = Math.min(tableRect.bottom, wrapperRect?.bottom ?? tableRect.bottom);

  if (drag.band === "row") {
    const y = target.side === "before" ? targetRect.top : targetRect.bottom;
    drag.indicator.style.width = `${Math.max(0, visibleRight - visibleLeft)}px`;
    drag.indicator.style.height = "3px";
    drag.indicator.style.transform = `translate3d(${visibleLeft}px, ${y - 1.5}px, 0)`;
    drag.indicator.dataset.label = `Drop to row ${target.destination + 1}`;
  } else {
    const x = target.side === "before" ? targetRect.left : targetRect.right;
    drag.indicator.style.width = "3px";
    drag.indicator.style.height = `${Math.max(0, visibleBottom - visibleTop)}px`;
    drag.indicator.style.transform = `translate3d(${x - 1.5}px, ${visibleTop}px, 0)`;
    drag.indicator.dataset.label = `Drop to column ${target.destination + 1}`;
  }
  drag.indicator.classList.add("is-visible");
}

function editorElementFromPoint(
  view: EditorView,
  clientX: number,
  clientY: number,
): Element | null {
  const ownerDocument = view.dom.ownerDocument;
  const hostWindow = ownerWindow(view.dom);
  const root = view.dom.getRootNode();
  if (root instanceof hostWindow.ShadowRoot && typeof root.elementFromPoint === "function") {
    return root.elementFromPoint(clientX, clientY);
  }
  return ownerDocument.elementFromPoint(clientX, clientY);
}

function tableDropTargetFromPoint(
  view: EditorView,
  drag: TableDragState,
  target: Element | null,
  clientX: number,
  clientY: number,
): TableDropTarget | null {
  if (!target) return null;
  const cell = target.closest<HTMLTableCellElement>("td, th");
  if (!cell || cell.closest("table") !== drag.tableElement) return null;

  const row = cell.closest<HTMLTableRowElement>("tr");
  const bandElement = drag.band === "row" ? row : cell;
  if (!bandElement) return null;
  const rect = bandElement.getBoundingClientRect();
  const pointer = drag.band === "row" ? clientY : clientX;
  const start = drag.band === "row" ? rect.top : rect.left;
  const size = drag.band === "row" ? rect.height : rect.width;

  // DOM rowIndex/cellIndex describe physical elements, not ProseMirror's
  // logical table grid. Resolve the cell through TableMap so pasted rowspan
  // and colspan cells target the same indexes the move commands consume.
  const insideCell = view.posAtDOM(cell, 0);
  const $cell = view.state.doc.resolve(insideCell);
  let cellDepth = -1;
  let tableDepth = -1;
  for (let depth = $cell.depth; depth > 0; depth -= 1) {
    const name = $cell.node(depth).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) {
      cellDepth = depth;
    } else if (cellDepth >= 0 && name === "table") {
      tableDepth = depth;
      break;
    }
  }
  if (cellDepth < 0 || tableDepth < 0) return null;
  const tableNode = $cell.node(tableDepth);
  const map = TableMap.get(tableNode);
  const cellOffset = $cell.before(cellDepth) - $cell.start(tableDepth);
  const cellRect = map.findCell(cellOffset);
  const logicalStart = drag.band === "row" ? cellRect.top : cellRect.left;
  const logicalEnd = drag.band === "row" ? cellRect.bottom : cellRect.right;
  const span = Math.max(1, logicalEnd - logicalStart);
  // A zero-size rect occurs in jsdom and transiently while Chromium lays out
  // newly inserted decorations. Preserve the previous intuitive fallback:
  // a pointer at/after the origin means the trailing edge.
  const fraction =
    size > 0
      ? Math.min(0.999_999, Math.max(0, (pointer - start) / size))
      : pointer < start
        ? 0
        : 0.999_999;
  const scaled = fraction * span;
  const index = logicalStart + Math.floor(scaled);
  const side: TableDropSide = scaled - Math.floor(scaled) < 0.5 ? "before" : "after";
  return {
    index,
    side,
    bandElement,
    destination: resolveTableDropDestination({
      sourceIndex: drag.index,
      targetIndex: index,
      side,
      bandCount: drag.band === "row" ? map.height : map.width,
    }),
  };
}

function markTableDropTarget(
  view: EditorView,
  drag: TableDragState,
  target: TableDropTarget,
): void {
  clearTableDropTargetChrome(view);
  const gripSelector =
    drag.band === "row"
      ? `[data-table-row="${target.index}"]`
      : `[data-table-column="${target.index}"]`;
  drag.tableElement.querySelector(gripSelector)?.classList.add("is-drop-target");
  target.bandElement.classList.add(
    target.side === "before" ? "dohc-table-drop-before" : "dohc-table-drop-after",
  );
  positionTableDropIndicator(drag, target);
}

function findVerticalScrollContainer(view: EditorView): HTMLElement | null {
  const hostWindow = ownerWindow(view.dom);
  let element = view.dom.parentElement;
  while (element) {
    const overflowY = hostWindow.getComputedStyle(element).overflowY;
    if (/(auto|scroll)/.test(overflowY) && element.scrollHeight > element.clientHeight) {
      return element;
    }
    element = element.parentElement;
  }
  return null;
}

function autoScrollTableDrag(drag: TableDragState, clientY: number): void {
  const scroller = drag.scrollContainer;
  if (!scroller) return;
  const rect = scroller.getBoundingClientRect();
  const edge = Math.min(64, Math.max(36, rect.height * 0.1));
  let delta = 0;
  if (clientY < rect.top + edge) {
    delta = -Math.ceil((rect.top + edge - clientY) / 4);
  } else if (clientY > rect.bottom - edge) {
    delta = Math.ceil((clientY - (rect.bottom - edge)) / 4);
  }
  if (delta !== 0) scroller.scrollTop += Math.max(-18, Math.min(delta, 18));
}

function updateTableDragTarget(
  view: EditorView,
  drag: TableDragState,
  hitTarget: Element | null,
  clientX: number,
  clientY: number,
): TableDropTarget | null {
  const target = tableDropTargetFromPoint(view, drag, hitTarget, clientX, clientY);
  if (!target) {
    clearTableDropTargetChrome(view);
    drag.indicator.classList.remove("is-visible");
    drag.dropTarget = undefined;
    return null;
  }

  autoScrollTableDrag(drag, clientY);

  const changed = drag.dropTarget?.index !== target.index || drag.dropTarget?.side !== target.side;
  drag.dropTarget = target;
  if (target.destination === drag.index) {
    clearTableDropTargetChrome(view);
    drag.indicator.classList.remove("is-visible");
  } else {
    markTableDropTarget(view, drag, target);
  }
  if (changed) {
    const label = drag.band === "row" ? "row" : "column";
    const titledLabel = drag.band === "row" ? "Row" : "Column";
    announceTableDrag(
      view,
      target.destination === drag.index
        ? `${titledLabel} ${drag.index + 1}, original position.`
        : `Move ${label} ${drag.index + 1} ${target.side} ${label} ${target.index + 1}.`,
    );
  }
  return target;
}

function finishTableDrop(
  runtime: TableControlsRuntime,
  view: EditorView,
  drag: TableDragState,
  target: TableDropTarget | undefined,
): void {
  drag.preview.remove();
  drag.indicator.remove();
  drag.sourceButton.setAttribute("aria-grabbed", "false");
  suppressTableGripClickUntil.set(drag.sourceButton, Date.now() + 250);

  if (target && target.destination !== drag.index) {
    const sourceTable = drag.band === "row" ? tableAtCellPos(view.state.doc, drag.cellPos) : null;
    const rowHeights = sourceTable
      ? Array.from({ length: sourceTable.node.childCount }, (_, index) => {
          const height = sourceTable.node.child(index).attrs.height;
          return typeof height === "number" && Number.isFinite(height) ? height : null;
        })
      : null;
    // prosemirror-tables resolves rowspan/colspan ranges from the current
    // selection even when its `pos` option identifies the table. Move the
    // selection only after pointer release, when rebuilding decorations can
    // no longer invalidate the active handle.
    focusCell(view, drag.cellPos);
    const command =
      drag.band === "column"
        ? moveTableColumn({
            from: drag.index,
            to: target.destination,
            pos: drag.cellPos,
          })
        : moveTableRow({
            from: drag.index,
            to: target.destination,
            pos: drag.cellPos,
          });
    const moved = runTableCommand(view, command);
    if (moved && sourceTable && rowHeights) {
      const [movedHeight] = rowHeights.splice(drag.index, 1);
      rowHeights.splice(target.destination, 0, movedHeight ?? null);
      setTableRowHeights(view, sourceTable.pos, rowHeights);
    }
    announceTableDrag(
      view,
      moved
        ? `${drag.band === "row" ? "Row" : "Column"} ${drag.index + 1} moved to position ${target.destination + 1}.`
        : `dohc could not move ${drag.band} ${drag.index + 1}.`,
    );
  }
  runtime.activeDrag = null;
  clearTableDragChrome(view);
}

function configureGripDrag(
  runtime: TableControlsRuntime,
  view: EditorView,
  button: HTMLButtonElement,
  band: TableBand,
  index: number,
  cellPos: WidgetPos,
): void {
  button.draggable = false;
  const hostWindow = ownerWindow(view.dom);

  let pointerSession:
    | {
        pointerId: number;
        startX: number;
        startY: number;
        dragging: boolean;
        preview: HTMLElement | null;
      }
    | undefined;

  const detachReleaseFallbacks = () => {
    hostWindow.removeEventListener("pointermove", handleWindowPointerMove, true);
    hostWindow.removeEventListener("pointerup", handleWindowPointerUp, true);
    hostWindow.removeEventListener("mouseup", handleWindowMouseUp, true);
    hostWindow.removeEventListener("pointercancel", handleWindowPointerCancel, true);
    hostWindow.removeEventListener("keydown", handleWindowKeyDown, true);
  };

  const releasePointer = (pointerId: number) => {
    try {
      if (button.hasPointerCapture?.(pointerId)) {
        button.releasePointerCapture(pointerId);
      }
    } catch {
      // The browser may release capture itself after pointerup/cancel.
    }
  };

  const cancelPointerDrag = (message?: string) => {
    const session = pointerSession;
    if (!session) return;
    detachReleaseFallbacks();
    runtime.cancelPointer = null;
    session.preview?.remove();
    runtime.activeDrag?.indicator.remove();
    button.setAttribute("aria-grabbed", "false");
    if (session.dragging) {
      suppressTableGripClickUntil.set(button, Date.now() + 250);
      if (message) announceTableDrag(view, message);
    }
    runtime.activeDrag = null;
    clearTableDragChrome(view);
    pointerSession = undefined;
    releasePointer(session.pointerId);
  };

  const beginPointerDrag = (event: PointerEvent): TableDragState | null => {
    const tableElement = button.closest("table");
    const sourceCellPos = cellPos();
    if (!tableElement || !pointerSession || sourceCellPos === undefined) return null;
    runtime.closeMenu?.();
    runtime.closeMenu = null;
    const preview = createTableDragPreview(view, band, index);
    const indicator = createTableDropIndicator(view, band);
    const drag: TableDragState = {
      band,
      index,
      cellPos: sourceCellPos,
      tableElement,
      sourceButton: button,
      scrollContainer: findVerticalScrollContainer(view),
      preview,
      indicator,
    };
    runtime.activeDrag = drag;
    pointerSession.dragging = true;
    pointerSession.preview = preview;
    positionTableDragPreview(pointerSession.preview, event.clientX, event.clientY);

    // Do not create a ProseMirror row/column selection here. That dispatches a
    // transaction, rebuilds the table decorations, and detaches the handle
    // that currently owns pointer capture. The drag-source classes below give
    // the same visual feedback without invalidating the active gesture.
    tableElement.classList.add("is-reordering");
    button.classList.add("is-dragging");
    button.setAttribute("aria-grabbed", "true");
    markTableBand(tableElement, band, index, "dohc-table-drag-source");
    announceTableDrag(
      view,
      `Moving ${band} ${index + 1}. Drag over any cell to choose a new position.`,
    );
    return drag;
  };

  const finishPointerDragAt = (clientX: number, clientY: number, pointerId?: number) => {
    const session = pointerSession;
    if (!session || (pointerId !== undefined && session.pointerId !== pointerId)) {
      return;
    }
    detachReleaseFallbacks();
    runtime.cancelPointer = null;
    if (!session.dragging || !runtime.activeDrag) {
      pointerSession = undefined;
      releasePointer(session.pointerId);
      return;
    }
    const drag = runtime.activeDrag;
    const hitTarget = editorElementFromPoint(view, clientX, clientY);
    const previousTarget = drag.dropTarget;
    const target =
      (hitTarget ? updateTableDragTarget(view, drag, hitTarget, clientX, clientY) : null) ??
      previousTarget;
    pointerSession = undefined;
    releasePointer(session.pointerId);
    finishTableDrop(runtime, view, drag, target);
  };

  function handleWindowPointerUp(event: PointerEvent): void {
    finishPointerDragAt(event.clientX, event.clientY, event.pointerId);
  }

  function handleWindowPointerMove(event: PointerEvent): void {
    const session = pointerSession;
    if (!session || session.pointerId !== event.pointerId) return;
    if (!session.dragging) {
      const dx = event.clientX - session.startX;
      const dy = event.clientY - session.startY;
      if (dx * dx + dy * dy < 25) return;
    }
    const drag = runtime.activeDrag ?? beginPointerDrag(event);
    if (!drag || !pointerSession?.preview) return;
    event.preventDefault();
    event.stopPropagation();
    positionTableDragPreview(pointerSession.preview, event.clientX, event.clientY);
    const hitTarget = editorElementFromPoint(view, event.clientX, event.clientY);
    updateTableDragTarget(view, drag, hitTarget, event.clientX, event.clientY);
  }

  function handleWindowMouseUp(event: MouseEvent): void {
    if (event.button === 0) finishPointerDragAt(event.clientX, event.clientY);
  }

  function handleWindowPointerCancel(): void {
    cancelPointerDrag("Table reorder cancelled after pointer input ended.");
  }

  function handleWindowKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    event.preventDefault();
    cancelPointerDrag("Table reorder cancelled.");
  }

  button.addEventListener("pointerdown", (event) => {
    if (view.editable === false || event.button !== 0) return;
    runtime.cancelPointer?.();
    pointerSession = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      preview: null,
    };
    runtime.cancelPointer = () => cancelPointerDrag("Table reorder cancelled.");
    try {
      button.setPointerCapture?.(event.pointerId);
    } catch {
      // Electron supports capture; this only guards synthetic/test renderers.
    }
    // Track on the window so the gesture survives a lost capture or a handle
    // moving out from under the cursor while the table updates visually.
    hostWindow.addEventListener("pointermove", handleWindowPointerMove, true);
    hostWindow.addEventListener("pointerup", handleWindowPointerUp, true);
    // Some Electron/automation paths emit mouseup without a matching pointerup.
    hostWindow.addEventListener("mouseup", handleWindowMouseUp, true);
    hostWindow.addEventListener("pointercancel", handleWindowPointerCancel, true);
    hostWindow.addEventListener("keydown", handleWindowKeyDown, true);
  });

  // This local listener is also needed by embedded/synthetic DOMs whose
  // pointer events do not traverse the owning window's capture phase.
  button.addEventListener("pointermove", handleWindowPointerMove);

  button.addEventListener("pointerup", (event) => {
    if (!pointerSession || pointerSession.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    finishPointerDragAt(event.clientX, event.clientY, event.pointerId);
  });

  button.addEventListener("pointercancel", () => {
    cancelPointerDrag("Table reorder cancelled after pointer input ended.");
  });
}

function configureRowResize(
  runtime: TableControlsRuntime,
  view: EditorView,
  button: HTMLButtonElement,
  rowPos: WidgetPos,
  rowIndex: number,
): void {
  const hostWindow = ownerWindow(view.dom);

  const detach = () => {
    hostWindow.removeEventListener("pointermove", onPointerMove, true);
    hostWindow.removeEventListener("pointerup", onPointerUp, true);
    hostWindow.removeEventListener("mouseup", onMouseUp, true);
    hostWindow.removeEventListener("pointercancel", onPointerCancel, true);
    hostWindow.removeEventListener("keydown", onKeyDown, true);
  };

  const releasePointer = (pointerId: number) => {
    try {
      if (button.hasPointerCapture?.(pointerId)) {
        button.releasePointerCapture(pointerId);
      }
    } catch {
      // Synthetic renderers and a browser-completed pointerup may release it.
    }
  };

  const finish = (commit: boolean) => {
    const resize = runtime.activeRowResize;
    if (!resize || resize.handle !== button) return;
    const heightChanged = resize.currentHeight !== resize.startHeight;
    detach();
    runtime.cancelPointer = null;
    runtime.activeRowResize = null;
    resize.tableElement.classList.remove("is-resizing-row");
    resize.rowElement.classList.remove("dohc-table-row-is-resizing");
    button.classList.remove("is-resizing");
    button.setAttribute("aria-grabbed", "false");
    releasePointer(resize.pointerId);
    if (commit && heightChanged) {
      setTableRowHeight(view, resize.rowPos, resize.currentHeight);
      announceTableDrag(
        view,
        `Row ${resize.rowIndex + 1} height set to ${Math.round(resize.currentHeight)} pixels.`,
      );
    } else {
      resize.rowElement.style.height = resize.originalInlineHeight;
      if (!commit) {
        announceTableDrag(view, `Row ${resize.rowIndex + 1} resize cancelled.`);
      }
    }
  };

  function onPointerMove(event: PointerEvent): void {
    const resize = runtime.activeRowResize;
    if (!resize || resize.handle !== button || event.pointerId !== resize.pointerId) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    resize.currentHeight = Math.max(
      MIN_ROW_HEIGHT,
      Math.round(resize.startHeight + event.clientY - resize.startY),
    );
    resize.rowElement.style.height = `${resize.currentHeight}px`;
  }

  function onPointerUp(event: PointerEvent): void {
    const resize = runtime.activeRowResize;
    if (!resize || event.pointerId !== resize.pointerId) return;
    finish(true);
  }

  function onPointerCancel(): void {
    finish(false);
  }

  function onMouseUp(event: MouseEvent): void {
    if (event.button === 0) finish(true);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    event.preventDefault();
    finish(false);
  }

  button.addEventListener("pointerdown", (event) => {
    if (view.editable === false || event.button !== 0) return;
    const rowElement = button.closest<HTMLTableRowElement>("tr");
    const tableElement = button.closest<HTMLTableElement>("table");
    const currentRowPos = rowPos();
    if (!rowElement || !tableElement || currentRowPos === undefined) return;
    stopEditorMouseEvent(event);
    runtime.cancelPointer?.();
    const measuredHeight = rowElement.getBoundingClientRect().height;
    const startHeight = Math.max(
      MIN_ROW_HEIGHT,
      Math.round(measuredHeight || Number(rowElement.dataset.rowHeight) || MIN_ROW_HEIGHT),
    );
    runtime.activeRowResize = {
      rowPos: currentRowPos,
      rowIndex,
      rowElement,
      tableElement,
      handle: button,
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight,
      currentHeight: startHeight,
      originalInlineHeight: rowElement.style.height,
    };
    runtime.cancelPointer = () => finish(false);
    tableElement.classList.add("is-resizing-row");
    rowElement.classList.add("dohc-table-row-is-resizing");
    button.classList.add("is-resizing");
    button.setAttribute("aria-grabbed", "true");
    try {
      button.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture is available in Electron; tests may omit it.
    }
    hostWindow.addEventListener("pointermove", onPointerMove, true);
    hostWindow.addEventListener("pointerup", onPointerUp, true);
    hostWindow.addEventListener("mouseup", onMouseUp, true);
    hostWindow.addEventListener("pointercancel", onPointerCancel, true);
    hostWindow.addEventListener("keydown", onKeyDown, true);
  });

  // Keep synthetic/embedded DOMs functional when their pointer events do not
  // reach the owning window's capture phase.
  button.addEventListener("pointermove", onPointerMove);
  button.addEventListener("pointerup", onPointerUp);
  button.addEventListener("pointercancel", onPointerCancel);
  button.addEventListener("mouseup", onMouseUp);

  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    stopEditorMouseEvent(event);
    const rowElement = button.closest<HTMLTableRowElement>("tr");
    const currentRowPos = rowPos();
    if (!rowElement || currentRowPos === undefined) return;
    const current = Math.max(
      MIN_ROW_HEIGHT,
      Math.round(rowElement.getBoundingClientRect().height || MIN_ROW_HEIGHT),
    );
    const direction = event.key === "ArrowDown" ? 1 : -1;
    const amount = event.shiftKey ? 10 : 2;
    setTableRowHeight(view, currentRowPos, Math.max(MIN_ROW_HEIGHT, current + direction * amount));
  });

  button.addEventListener("dblclick", (event) => {
    stopEditorMouseEvent(event);
    const currentRowPos = rowPos();
    if (currentRowPos === undefined) return;
    setTableRowHeight(view, currentRowPos, null);
    announceTableDrag(view, `Row ${rowIndex + 1} height reset to fit its content.`);
  });
}

function buildRowResizeHandle(
  runtime: TableControlsRuntime,
  view: EditorView,
  rowPos: WidgetPos,
  rowIndex: number,
): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dohc-table-row-resize";
  button.dataset.tableRowResize = String(rowIndex);
  button.title = `Resize row ${rowIndex + 1}; double-click to reset`;
  button.setAttribute("aria-label", `Resize row ${rowIndex + 1}`);
  button.setAttribute("aria-grabbed", "false");
  button.setAttribute("contenteditable", "false");
  button.disabled = view.editable === false;
  configureRowResize(runtime, view, button, rowPos, rowIndex);
  return button;
}

function buildColumnGrip(
  runtime: TableControlsRuntime,
  view: EditorView,
  cellPos: WidgetPos,
  colIndex: number,
): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dohc-table-grip dohc-table-grip--col";
  button.dataset.col = String(colIndex);
  button.title = `Column ${colIndex + 1}. Drag to reorder, click for options.`;
  button.setAttribute("aria-label", `Select column ${colIndex + 1}`);
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("data-table-column", String(colIndex));
  button.setAttribute("contenteditable", "false");
  button.disabled = view.editable === false;
  configureGripDrag(runtime, view, button, "column", colIndex, cellPos);
  button.addEventListener("mousedown", stopPropagation);
  button.addEventListener("click", (event) => {
    stopEditorMouseEvent(event);
    if (Date.now() < (suppressTableGripClickUntil.get(button) ?? 0)) return;
    const currentCellPos = cellPos();
    if (currentCellPos === undefined) return;
    selectColumn(view, currentCellPos);
    openGripMenu(runtime, view, button, columnMenuItems(view.state, currentCellPos), "column");
  });
  return button;
}

function buildRowGrip(
  runtime: TableControlsRuntime,
  view: EditorView,
  cellPos: WidgetPos,
  rowIndex: number,
): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dohc-table-grip dohc-table-grip--row";
  button.dataset.row = String(rowIndex);
  button.title = `Row ${rowIndex + 1}. Drag to reorder, click for options.`;
  button.setAttribute("aria-label", `Select row ${rowIndex + 1}`);
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("data-table-row", String(rowIndex));
  button.setAttribute("contenteditable", "false");
  button.disabled = view.editable === false;
  configureGripDrag(runtime, view, button, "row", rowIndex, cellPos);
  button.addEventListener("mousedown", stopPropagation);
  button.addEventListener("click", (event) => {
    stopEditorMouseEvent(event);
    if (Date.now() < (suppressTableGripClickUntil.get(button) ?? 0)) return;
    const currentCellPos = cellPos();
    if (currentCellPos === undefined) return;
    selectRow(view, currentCellPos);
    openGripMenu(runtime, view, button, rowMenuItems(currentCellPos), "row");
  });
  return button;
}

function buildTableMenuButton(
  runtime: TableControlsRuntime,
  view: EditorView,
  cellPos: WidgetPos,
): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dohc-table-menu-btn";
  button.title = "Table options";
  button.setAttribute("aria-label", "Table options");
  button.setAttribute("contenteditable", "false");
  button.disabled = view.editable === false;
  button.addEventListener("mousedown", stopEditorMouseEvent);
  button.addEventListener("click", (event) => {
    stopEditorMouseEvent(event);
    const currentCellPos = cellPos();
    if (currentCellPos === undefined) return;
    focusCell(view, currentCellPos);
    const $cell = view.state.doc.resolve(currentCellPos);
    const items = tableMenuItems($cell.before(-1), $cell.node(-1));
    openGripMenu(runtime, view, button, items, "table");
  });
  return button;
}

// Notion-style append strips: a slim "+" strip hugging the table's full
// right edge (append column) and full bottom edge (append row). Each is
// anchored inside a corner cell (top-right for the column, bottom-left for
// the row) so it tracks the live-resized table box the same way the grips
// do, and floats into the outer margin via negative CSS offsets. A
// cell-anchored widget can only span its own cell via CSS, so
// sizeAppendStrips stretches each strip to the full table edge with inline
// offsets.
function buildAppendColumnButton(view: EditorView, lastColCellPos: WidgetPos): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dohc-table-append dohc-table-append--col";
  button.title = "Add column";
  button.setAttribute("aria-label", "Add column");
  button.setAttribute("contenteditable", "false");
  button.disabled = view.editable === false;
  button.addEventListener("mousedown", stopEditorMouseEvent);
  button.addEventListener("click", (event) => {
    stopEditorMouseEvent(event);
    const cellPos = lastColCellPos();
    if (cellPos !== undefined) appendColumn(view, cellPos);
  });
  return button;
}

function buildAppendRowButton(view: EditorView, lastRowCellPos: WidgetPos): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dohc-table-append dohc-table-append--row";
  button.title = "Add row";
  button.setAttribute("aria-label", "Add row");
  button.setAttribute("contenteditable", "false");
  button.disabled = view.editable === false;
  button.addEventListener("mousedown", stopEditorMouseEvent);
  button.addEventListener("click", (event) => {
    stopEditorMouseEvent(event);
    const cellPos = lastRowCellPos();
    if (cellPos !== undefined) appendRow(view, cellPos);
  });
  return button;
}

function isTableNode(node: { type: { name: string } }): boolean {
  return node.type.name === "table";
}

// A control reads its document position when it's used. Its widget key holds
// no position, so ProseMirror keeps the control's DOM when text before the
// table moves, and a position captured at build time would go stale.
type WidgetPos = () => number | undefined;

function tableMenuDecoration(runtime: TableControlsRuntime, cellPos: number): Decoration {
  return widgetDecoration(
    cellPos + 1,
    cellPos,
    (view, anchorPos) => buildTableMenuButton(runtime, view, anchorPos),
    "dohc-table-menu",
  );
}

function tablePosAt(doc: PMNode, pos: number | null): number | null {
  if (pos === null || pos < 0 || pos > doc.content.size) return null;
  const node = doc.nodeAt(pos);
  return node && isTableNode(node) ? pos : null;
}

function tablePosAround(doc: PMNode, pos: number): number | null {
  const $pos = doc.resolve(pos);
  for (let depth = 1; depth <= $pos.depth; depth += 1) {
    if (isTableNode($pos.node(depth))) return $pos.before(depth);
  }
  return tablePosAt(doc, pos);
}

function tablePosFromElement(view: EditorView, element: Element): number | null {
  const table =
    element.closest("table") ?? element.closest(".tableWrapper")?.querySelector("table");
  if (!table || !view.dom.contains(table)) return null;
  try {
    return tablePosAround(view.state.doc, view.posAtDOM(table, 0));
  } catch {
    return null;
  }
}

const NO_TABLES: readonly number[] = [];

function mountedTablesFor(hover: number | null, caret: number | null): readonly number[] {
  if (hover === null && caret === null) return NO_TABLES;
  if (hover === null) return [caret!];
  if (caret === null || hover === caret) return [hover];
  return hover < caret ? [hover, caret] : [caret, hover];
}

function sameTablePositions(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((pos, index) => pos === b[index]);
}

type TableControlsState = {
  hover: number | null;
  caret: number | null;
  mounted: readonly number[];
  decorations: DecorationSet;
};

const isTableControlSpec = (spec: { tableControl?: boolean }) => spec.tableControl === true;

// Places a widget at `pos` for a control that acts on `anchor`.
function widgetDecoration(
  pos: number,
  anchor: number,
  toDOM: (view: EditorView, anchorPos: WidgetPos) => HTMLElement,
  key: string,
): Decoration {
  const offset = pos - anchor;
  return Decoration.widget(
    pos,
    (view, getPos) =>
      toDOM(view, () => {
        const widgetPos = getPos();
        return widgetPos === undefined ? undefined : widgetPos - offset;
      }),
    {
      side: -1,
      key,
      tableControl: true,
      ignoreSelection: true,
      stopEvent: () => true,
    },
  );
}

// Calls `visit` for each table that overlaps from..to. A textblock holds only
// inline content, so the walk never enters one.
function tablesBetween(
  doc: PMNode,
  from: number,
  to: number,
  visit: (node: PMNode, pos: number) => void,
): void {
  doc.nodesBetween(from, to, (node, pos) => {
    if (!isTableNode(node)) return !node.isTextblock;
    visit(node, pos);
    return false;
  });
}

function buildTableControlsState(
  doc: PMNode,
  hover: number | null,
  caret: number | null,
  runtime: TableControlsRuntime,
  rowResizeEnabled: boolean,
): TableControlsState {
  const mounted = mountedTablesFor(hover, caret);
  const decorations: Decoration[] = [];
  tablesBetween(doc, 0, doc.content.size, (node, pos) => {
    if (mounted.includes(pos)) {
      pushTableControls(decorations, node, pos, runtime, rowResizeEnabled);
    }
    for (const cell of numberCells(node, pos)) decorations.push(numberCellDecoration(cell));
  });
  return { hover, caret, mounted, decorations: DecorationSet.create(doc, decorations) };
}

function syncMountedTableControls(
  decorations: DecorationSet,
  doc: PMNode,
  previousMounted: readonly number[],
  nextMounted: readonly number[],
  runtime: TableControlsRuntime,
  rowResizeEnabled: boolean,
): DecorationSet {
  let next = decorations;
  const stale: Decoration[] = [];
  for (const pos of previousMounted) {
    if (nextMounted.includes(pos)) continue;
    const node = doc.nodeAt(pos);
    if (!node || !isTableNode(node)) continue;
    const end = pos + node.nodeSize;
    for (const dec of next.find(pos, end, isTableControlSpec)) {
      if (dec.from >= pos && dec.to <= end) stale.push(dec);
    }
  }
  if (stale.length > 0) next = next.remove(stale);

  const added: Decoration[] = [];
  for (const pos of nextMounted) {
    const node = doc.nodeAt(pos);
    if (!node || !isTableNode(node)) continue;
    const end = pos + node.nodeSize;
    const existing = next
      .find(pos, end, isTableControlSpec)
      .some((dec) => dec.from >= pos && dec.to <= end);
    if (!existing) pushTableControls(added, node, pos, runtime, rowResizeEnabled);
  }
  return added.length > 0 ? next.add(doc, added) : next;
}

function updateTableControlsState(
  old: TableControlsState,
  before: PMNode,
  doc: PMNode,
  hover: number | null | undefined,
  caret: number | null,
  runtime: TableControlsRuntime,
  rowResizeEnabled: boolean,
): TableControlsState {
  const { range, mapping } = documentChange(before, doc);
  const mappedHover =
    hover !== undefined
      ? hover
      : old.hover === null
        ? null
        : (() => {
            const mapped = mapping.mapResult(old.hover, 1);
            return mapped.deleted ? null : mapped.pos;
          })();
  const nextHover = tablePosAt(doc, mappedHover);
  const nextCaret = tablePosAt(doc, caret);
  const nextMounted = mountedTablesFor(nextHover, nextCaret);
  const mappedOldMounted =
    old.mounted.length === 0
      ? NO_TABLES
      : old.mounted.flatMap((pos) => {
          const mapped = mapping.mapResult(pos, 1);
          return mapped.deleted ? [] : [mapped.pos];
        });

  let decorations = old.decorations.map(mapping, doc);
  if (range) {
    const orphaned = decorations
      .find(range.from, range.to, isTableControlSpec)
      .filter((dec) => dec.from >= range.from && dec.to <= range.to);
    if (orphaned.length > 0) decorations = decorations.remove(orphaned);

    const added: Decoration[] = [];
    tablesBetween(doc, range.from, range.to, (node, pos) => {
      const end = pos + node.nodeSize;
      const stale = decorations
        .find(pos, end)
        .filter((decoration) => decoration.from >= pos && decoration.to <= end);
      const cells = numberCells(node, pos);
      const spans = new Set(cells.map((cell) => `${cell.from}:${cell.to}`));
      const kept = stale.filter((decoration) => decoration.spec.numberCell === true);
      const same =
        kept.length === cells.length &&
        kept.every((decoration) => spans.has(`${decoration.from}:${decoration.to}`));
      decorations = decorations.remove(
        same ? stale.filter((decoration) => decoration.spec.numberCell !== true) : stale,
      );
      if (nextMounted.includes(pos)) {
        pushTableControls(added, node, pos, runtime, rowResizeEnabled);
      }
      if (!same) for (const cell of cells) added.push(numberCellDecoration(cell));
    });
    if (added.length > 0) decorations = decorations.add(doc, added);
  }
  decorations = syncMountedTableControls(
    decorations,
    doc,
    mappedOldMounted,
    nextMounted,
    runtime,
    rowResizeEnabled,
  );
  return { hover: nextHover, caret: nextCaret, mounted: nextMounted, decorations };
}

type Span = { from: number; to: number };

const NUMBER_CELL = { style: "text-align: right" };

function numberCellDecoration(cell: Span): Decoration {
  return Decoration.node(cell.from, cell.to, NUMBER_CELL, { numberCell: true });
}

function numberCells(node: PMNode, pos: number): Span[] {
  if (isUnevenTable(node)) return [];
  const map = TableMap.get(node);
  const cells = new Map<number, { row: number; node: PMNode; text: string }>();
  node.forEach((rowNode, rowOffset, row) => {
    rowNode.forEach((cellNode, cellOffset) => {
      cells.set(rowOffset + 1 + cellOffset, {
        row,
        node: cellNode,
        text: cellNode.textBetween(0, cellNode.content.size, "\n", () => OBJECT),
      });
    });
  });
  const at = (row: number, column: number) => map.map[row * map.width + column]!;
  const rows = Array.from({ length: map.height }, (_, row) =>
    Array.from({ length: map.width }, (_, column) => {
      const found = cells.get(at(row, column));
      return found?.row === row ? found.text : "";
    }),
  );
  const aligned = (column: number) =>
    Array.from({ length: map.height }, (_, row) => cells.get(at(row, column))).some(
      (found) => found !== undefined && found.node.attrs.align != null,
    );
  const numeric = numberColumns(rows, aligned);
  if (numeric.size === 0) return [];
  const covered = new Map<number, boolean>();
  for (let row = 0; row < map.height; row += 1)
    for (let column = 0; column < map.width; column += 1) {
      const offset = at(row, column);
      covered.set(offset, (covered.get(offset) ?? true) && numeric.has(column));
    }
  const spans: Span[] = [];
  for (const [offset, numbers] of covered) {
    const found = cells.get(offset);
    const from = pos + 1 + offset;
    if (numbers && found) spans.push({ from, to: from + found.node.nodeSize });
  }
  return spans;
}

function pushTableControls(
  decorations: Decoration[],
  node: PMNode,
  pos: number,
  runtime: TableControlsRuntime,
  rowResizeEnabled: boolean,
): void {
  decorations.push(
    Decoration.node(pos, pos + node.nodeSize, { class: "dohc-table-node" }, { tableControl: true }),
  );
  const tableStart = pos + 1;
  if (isUnevenTable(node)) {
    if (node.firstChild?.firstChild) decorations.push(tableMenuDecoration(runtime, tableStart + 1));
    return;
  }
  const map = TableMap.get(node);

  // Column grips: one per column, anchored inside that column's row-0
  // cell. Dedup guards against pasted-in colspan cells (the editor never
  // creates spans itself — no merge UI — but pasted HTML tables can).
  let lastColCellPos = -1;
  for (let col = 0; col < map.width; col += 1) {
    const cellPos = tableStart + map.map[col];
    if (cellPos === lastColCellPos) continue;
    lastColCellPos = cellPos;
    const colIndex = col;
    decorations.push(
      widgetDecoration(
        cellPos + 1,
        cellPos,
        (view, anchorPos) => buildColumnGrip(runtime, view, anchorPos, colIndex),
        `dohc-table-col-${colIndex}`,
      ),
    );
  }

  // Table menu affordance: anchored inside the top-left cell (the
  // spreadsheet "select-all corner"), floated into the top-left margin.
  decorations.push(tableMenuDecoration(runtime, tableStart + map.map[0]));

  // Append-column "+": anchored inside the top-right cell, hugging the
  // table's right edge.
  const topRightCellPos = tableStart + map.map[map.width - 1];
  decorations.push(
    widgetDecoration(
      topRightCellPos + 1,
      topRightCellPos,
      (view, anchorPos) => buildAppendColumnButton(view, anchorPos),
      "dohc-table-append-col",
    ),
  );

  // Row grips: one per row, anchored inside that row's col-0 cell.
  let lastRowCellPos = -1;
  let rowPos = tableStart;
  for (let row = 0; row < map.height; row += 1) {
    const rowNode = node.child(row);
    const cellPos = tableStart + map.map[row * map.width];
    const rowIndex = row;
    if (cellPos !== lastRowCellPos) {
      lastRowCellPos = cellPos;
      decorations.push(
        widgetDecoration(
          cellPos + 1,
          cellPos,
          (view, anchorPos) => buildRowGrip(runtime, view, anchorPos, rowIndex),
          `dohc-table-row-${rowIndex}`,
        ),
      );
    }
    // The resize bar is anchored in the row's first physical cell rather
    // than TableMap's first logical slot. A rowspan from the row above can
    // own that logical slot, but each editable row still needs its own
    // height control and row node position.
    if (rowResizeEnabled && rowNode.childCount > 0) {
      const resizeCellPos = rowPos + 1;
      decorations.push(
        widgetDecoration(
          resizeCellPos + 1,
          rowPos,
          (view, anchorPos) => buildRowResizeHandle(runtime, view, anchorPos, rowIndex),
          `dohc-table-row-resize-${rowIndex}`,
        ),
      );
    }
    rowPos += rowNode.nodeSize;
  }

  // Append-row "+": anchored inside the bottom-left cell, hugging the
  // table's bottom edge.
  const bottomLeftCellPos = tableStart + map.map[(map.height - 1) * map.width];
  decorations.push(
    widgetDecoration(
      bottomLeftCellPos + 1,
      bottomLeftCellPos,
      (view, anchorPos) => buildAppendRowButton(view, anchorPos),
      "dohc-table-append-row",
    ),
  );
}

type AppendStripLayout = {
  rect: DOMRect;
  colStrip: HTMLElement | null;
  colTop: number | undefined;
  rowStrip: HTMLElement | null;
  rowLeft: number | undefined;
  handles: { handle: HTMLElement; left: number | undefined }[];
};

function measureAppendStrips(table: HTMLElement): AppendStripLayout {
  const colStrip = table.querySelector<HTMLElement>(".dohc-table-append--col");
  const rowStrip = table.querySelector<HTMLElement>(".dohc-table-append--row");
  return {
    rect: table.getBoundingClientRect(),
    colStrip,
    colTop: colStrip?.parentElement?.getBoundingClientRect().top,
    rowStrip,
    rowLeft: rowStrip?.parentElement?.getBoundingClientRect().left,
    handles: Array.from(
      table.querySelectorAll<HTMLElement>(".dohc-table-row-resize"),
      (handle) => ({ handle, left: handle.parentElement?.getBoundingClientRect().left }),
    ),
  };
}

// Stretch the append strips to span the table's full right/bottom edge.
// Inline styles override the CSS fallback (which only spans the anchor cell)
// because the strip's absolute-positioning containing block is its anchor
// cell, not the table.
function applyAppendStrips({
  rect,
  colStrip,
  colTop,
  rowStrip,
  rowLeft,
  handles,
}: AppendStripLayout): void {
  if (colStrip && colTop !== undefined) {
    colStrip.style.top = `${rect.top - colTop}px`;
    colStrip.style.height = `${rect.height}px`;
  }
  if (rowStrip && rowLeft !== undefined) {
    rowStrip.style.left = `${rect.left - rowLeft}px`;
    rowStrip.style.width = `${rect.width}px`;
  }
  for (const { handle, left } of handles) {
    if (left === undefined) continue;
    handle.style.left = `${rect.left - left}px`;
    handle.style.width = `${rect.width}px`;
  }
}

// Measure every table before writing any style. A read after a write forces
// a layout, so interleaving them costs one full layout per table.
function sizeAppendStrips(tables: Iterable<HTMLElement>): void {
  const layouts = Array.from(tables, measureAppendStrips);
  layouts.forEach(applyAppendStrips);
}

function sizeMountedAppendStrips(view: EditorView): void {
  const state = tableControlsKey.getState(view.state) as TableControlsState | undefined;
  if (!state || state.mounted.length === 0) return;
  const tables: HTMLElement[] = [];
  for (const pos of state.mounted) {
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof HTMLElement)) continue;
    const table = dom.matches("table") ? dom : dom.querySelector<HTMLElement>("table");
    if (table?.querySelector(".dohc-table-append")) tables.push(table);
  }
  if (tables.length > 0) sizeAppendStrips(tables);
}

// An edit can change the box of only the tables it touched.
function sizeChangedAppendStrips(view: EditorView, from: number, to: number): void {
  const tables: HTMLElement[] = [];
  tablesBetween(view.state.doc, from, to, (_node, pos) => {
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof HTMLElement)) return;
    const table = dom.matches("table") ? dom : dom.querySelector<HTMLElement>("table");
    if (table?.querySelector(".dohc-table-append")) tables.push(table);
  });
  if (tables.length > 0) sizeAppendStrips(tables);
}

type HoveredTable = { table: HTMLElement; col: number; row: number };

export function makeTableControlsPlugin(options: { rowResizeEnabled?: boolean } = {}): Plugin {
  const runtime = createTableControlsRuntime();
  const rowResizeEnabled = options.rowResizeEnabled ?? true;
  // Notion reveals one column handle (above the hovered column) and one row
  // handle (beside the hovered row) — not chrome on every row/column at
  // once. CSS alone can't express "the row-0 cell of whichever column the
  // pointer is in", so mousemove tracking toggles `is-active` on the
  // matching grips. Hovering a grip itself also keeps it active: grips are
  // DOM descendants of their anchor cell, so `closest("td, th")` still
  // resolves.
  let hovered: HoveredTable | null = null;

  const stateOf = (view: EditorView) =>
    tableControlsKey.getState(view.state) as TableControlsState | undefined;

  const TABLE_CONTROL_SELECTOR =
    ".dohc-table-grip, .dohc-table-row-resize, .dohc-table-append, .dohc-table-menu-btn";

  const activeElementInView = (view: EditorView): Element | null => {
    const root = view.dom.getRootNode();
    const active =
      "activeElement" in root && root.activeElement instanceof Element
        ? root.activeElement
        : view.dom.ownerDocument.activeElement;
    return active instanceof Element && view.dom.contains(active) ? active : null;
  };

  const focusedControlTablePos = (view: EditorView): number | null => {
    const active = activeElementInView(view);
    if (!active || !active.closest(TABLE_CONTROL_SELECTOR)) return null;
    return tablePosFromElement(view, active);
  };

  const hasActiveInteraction = (): boolean =>
    runtime.closeMenu !== null || runtime.activeDrag !== null || runtime.activeRowResize !== null;

  const dispatchHoverTable = (view: EditorView, hover: number | null): void => {
    const current = stateOf(view);
    if (!current || current.hover === hover) return;
    view.dispatch(
      view.state.tr.setMeta(tableControlsKey, { hover }).setMeta("addToHistory", false),
    );
  };

  const setHoverTable = (view: EditorView, hover: number | null): void => {
    const current = stateOf(view);
    if (!current || current.hover === hover) return;
    if (hasActiveInteraction()) return;
    const focusedPos = focusedControlTablePos(view);
    if (focusedPos !== null && focusedPos !== current.caret && hover !== focusedPos) return;
    dispatchHoverTable(view, hover);
  };

  const clearHover = (): void => {
    if (!hovered) return;
    hovered.table
      .querySelectorAll(".dohc-table-grip.is-active, .dohc-table-row-resize.is-active")
      .forEach((el) => el.classList.remove("is-active"));
    hovered = null;
  };

  // Re-assertable: a change inside a table rebuilds its grips, dropping the
  // class, so the plugin view's update() calls this again for the
  // still-hovered table.
  const applyHover = (): void => {
    if (!hovered) return;
    hovered.table
      .querySelector(`.dohc-table-grip--col[data-col="${hovered.col}"]`)
      ?.classList.add("is-active");
    hovered.table
      .querySelector(`.dohc-table-grip--row[data-row="${hovered.row}"]`)
      ?.classList.add("is-active");
    hovered.table
      .querySelector(`.dohc-table-row-resize[data-table-row-resize="${hovered.row}"]`)
      ?.classList.add("is-active");
  };

  const onMouseMove = (view: EditorView, event: MouseEvent): boolean => {
    const target = event.target;
    if (!(target instanceof Element)) return false;
    // Over the chrome itself (strips float outside the corner cell's box):
    // keep the current handles rather than re-deriving them from the corner
    // anchor cell.
    if (
      target.closest(
        ".dohc-table-grip, .dohc-table-row-resize, .dohc-table-append, .dohc-table-menu-btn",
      )
    ) {
      return false;
    }
    const targetTablePos = tablePosFromElement(view, target);
    if (event.buttons === 0 && targetTablePos !== null) {
      setHoverTable(view, targetTablePos);
    }
    const cell = target.closest("td, th");
    const table = cell?.closest("table");
    if (!cell || !table || !view.dom.contains(table)) {
      // Inactive grips ignore pointer events. Clearing on the first non-cell
      // move would deactivate a handle in the 5px table-to-pill gap and make
      // it unreachable, so keep it alive until the pointer leaves the outer
      // margin and the grip can catch its own hover/click on the way out.
      if (hovered) {
        const rect = hovered.table.getBoundingClientRect();
        const insideMargin =
          event.clientX >= rect.left - GRIP_MARGIN &&
          event.clientX <= rect.right + GRIP_MARGIN &&
          event.clientY >= rect.top - GRIP_MARGIN &&
          event.clientY <= rect.bottom + GRIP_MARGIN;
        if (insideMargin) return false;
      }
      clearHover();
      if (event.buttons === 0 && targetTablePos === null) {
        setHoverTable(view, null);
      }
      return false;
    }
    // Grips carry TableMap indices, so hover must use the same map: DOM
    // sibling counting drifts when a rowspan from above covers earlier
    // slots. A spanning cell activates its anchor row/column handle.
    const pos = view.posAtDOM(cell, 0);
    if (pos < 0) {
      clearHover();
      return false;
    }
    const $cell = cellAround(view.state.doc.resolve(pos));
    if (!$cell) {
      clearHover();
      return false;
    }
    const tableNode = $cell.node(-1);
    const rect = TableMap.get(tableNode).findCell($cell.pos - $cell.start(-1));
    const col = rect.left;
    const row = rect.top;
    if (!hovered || hovered.table !== table || hovered.col !== col || hovered.row !== row) {
      clearHover();
      hovered = { table, col, row };
      applyHover();
    }
    return false;
  };

  return new Plugin<TableControlsState>({
    key: tableControlsKey,
    appendTransaction(transactions, oldState, state) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      const resize = columnResizingPluginKey.getState(state);
      if (!resize?.dragging) return null;
      const handle = columnResizingPluginKey.getState(oldState)?.activeHandle ?? -1;
      // After a change outside the column's table, the view puts a lost
      // handle back (followColumnResize).
      if (handle > -1 && positionInUnchangedTable(oldState.doc, state.doc, handle) !== null)
        return null;
      // prosemirror-tables moves the handle of a deleted cell onto the next
      // cell. Deleting or replacing the cell deletes across its first position.
      const mapping = new Mapping();
      transactions.forEach((tr) => mapping.appendMapping(tr.mapping));
      const cellGone = handle > -1 && mapping.mapResult(handle + 1, -1).deletedAcross;
      if (resize.activeHandle === -1 || cellGone) {
        return state.tr.setMeta(columnResizingPluginKey, { setHandle: -1 });
      }
      return null;
    },
    state: {
      init(_, instance) {
        return buildTableControlsState(
          instance.doc,
          null,
          tablePosAround(instance.doc, instance.selection.from),
          runtime,
          rowResizeEnabled,
        );
      },
      apply(tr, old) {
        const moved = tr.getMeta(tableControlsKey) as { hover: number | null } | undefined;
        const nextCaret = tablePosAround(tr.doc, tr.selection.from);
        if (!tr.docChanged) {
          const nextHover = tablePosAt(tr.doc, moved ? moved.hover : old.hover);
          if (nextHover === old.hover && nextCaret === old.caret) return old;
          const nextMounted = mountedTablesFor(nextHover, nextCaret);
          if (sameTablePositions(old.mounted, nextMounted)) {
            return {
              hover: nextHover,
              caret: nextCaret,
              mounted: old.mounted,
              decorations: old.decorations,
            };
          }
          return {
            hover: nextHover,
            caret: nextCaret,
            mounted: nextMounted,
            decorations: syncMountedTableControls(
              old.decorations,
              tr.doc,
              old.mounted,
              nextMounted,
              runtime,
              rowResizeEnabled,
            ),
          };
        }
        return updateTableControlsState(
          old,
          tr.before,
          tr.doc,
          moved ? moved.hover : undefined,
          nextCaret,
          runtime,
          rowResizeEnabled,
        );
      },
    },
    props: {
      decorations(state) {
        return (tableControlsKey.getState(state) as TableControlsState | undefined)?.decorations;
      },
      handleDOMEvents: {
        mousemove: onMouseMove,
        focusout(view, event) {
          const target = event.target;
          if (!(target instanceof Element) || !target.closest(TABLE_CONTROL_SELECTOR)) return false;
          if (hasActiveInteraction()) return false;
          const current = stateOf(view);
          if (!current || current.hover === null) return false;
          const next = event.relatedTarget;
          if (
            next instanceof Element &&
            view.dom.contains(next) &&
            next.closest(TABLE_CONTROL_SELECTOR) &&
            tablePosFromElement(view, next) === current.hover
          ) {
            return false;
          }
          const hoveredPos = hovered?.table.isConnected
            ? tablePosFromElement(view, hovered.table)
            : null;
          if (hoveredPos !== current.hover) dispatchHoverTable(view, hoveredPos);
          return false;
        },
        mouseleave(view, event) {
          clearHover();
          if (event.buttons === 0) {
            setHoverTable(view, null);
            return false;
          }
          ownerWindow(view.dom).addEventListener(
            "mouseup",
            () => {
              if (!view.isDestroyed && !view.dom.matches(":hover")) setHoverTable(view, null);
            },
            { once: true },
          );
          return false;
        },
      },
      handleKeyDown(view, event) {
        if (event.key !== "Backspace" && event.key !== "Delete") return false;
        if (!deleteSelectedTableBand(view)) return false;
        event.preventDefault();
        return true;
      },
    },
    view(view) {
      let mountFrame = 0;
      let resizeFrame = 0;
      const observedTables = new Set<HTMLElement>();
      const scheduleObservedResize = () => {
        if (resizeFrame || view.isDestroyed) return;
        const run = () => {
          resizeFrame = 0;
          if (!view.isDestroyed) sizeMountedAppendStrips(view);
        };
        if (typeof requestAnimationFrame === "function") {
          resizeFrame = requestAnimationFrame(run);
        } else {
          run();
        }
      };
      // Pane resizing, loaded images, and column/row drags can change table
      // geometry without a document edit. Observe the mounted tables (at most
      // two: hovered and caret) rather than measuring every mousemove pixel.
      const resizeObserver =
        typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleObservedResize);
      const syncObservedTables = (currentView: EditorView) => {
        if (!resizeObserver) return;
        const state = stateOf(currentView);
        const nextTables = new Set<HTMLElement>();
        if (state) {
          for (const pos of state.mounted) {
            const dom = currentView.nodeDOM(pos);
            if (!(dom instanceof HTMLElement)) continue;
            const table = dom.matches("table") ? dom : dom.querySelector<HTMLElement>("table");
            if (table) nextTables.add(table);
          }
        }
        for (const table of observedTables) {
          if (nextTables.has(table)) continue;
          resizeObserver.unobserve(table);
          observedTables.delete(table);
        }
        for (const table of nextTables) {
          if (observedTables.has(table)) continue;
          resizeObserver.observe(table);
          observedTables.add(table);
        }
      };
      syncObservedTables(view);
      if (typeof requestAnimationFrame === "function") {
        mountFrame = requestAnimationFrame(() => {
          mountFrame = 0;
          if (!view.isDestroyed) sizeMountedAppendStrips(view);
        });
      }
      return {
        // An open grip menu closes over a raw cell position (see
        // columnMenuItems). If the doc shifts while it's open — e.g. a remote
        // collab edit inserting/removing a column — that offset goes stale and
        // an "Align …" click would target the wrong column. The menu is a
        // detached overlay element, not a decoration, so it isn't rebuilt with
        // the grips; tear it down on any doc change instead.
        update(view, prevState) {
          const { range } = documentChange(prevState.doc, view.state.doc);
          const docChanged = range !== null;
          // Not only on docChanged: a synced change replaces the whole
          // document even when nothing in it changed, and that still loses a
          // column resize's handle.
          followColumnResize(view, prevState);
          const resize = columnResizingPluginKey.getState(view.state);
          if (
            docChanged &&
            resize?.activeHandle === -1 &&
            columnResizingPluginKey.getState(prevState)?.dragging
          ) {
            clearColumnResizePreview(view);
          }
          if (docChanged && !followTableGesture(runtime, prevState.doc, view.state.doc)) {
            runtime.cancelPointer?.();
          }
          if (runtime.closeMenu && docChanged) {
            runtime.closeMenu();
            runtime.closeMenu = null;
          }
          // A change inside a table rebuilds its grips (dropping `is-active`)
          // and can change its box (added/removed rows): re-stretch its
          // strips and restore the hovered handles without waiting for the
          // next mousemove.
          const prevMounted =
            (tableControlsKey.getState(prevState) as TableControlsState | undefined)?.mounted ??
            NO_TABLES;
          const nextMounted = stateOf(view)?.mounted ?? NO_TABLES;
          const mountedChanged = !sameTablePositions(prevMounted, nextMounted);
          if (mountedChanged) {
            sizeMountedAppendStrips(view);
          } else if (range) {
            sizeChangedAppendStrips(view, range.from, range.to);
          }
          if (mountedChanged || docChanged) {
            syncObservedTables(view);
          }
          if (hovered) {
            if (!hovered.table.isConnected) {
              hovered = null;
              return;
            }
            applyHover();
          }
        },
        destroy() {
          if (mountFrame && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(mountFrame);
          }
          if (resizeFrame && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(resizeFrame);
          }
          resizeObserver?.disconnect();
          observedTables.clear();
          runtime.cancelPointer?.();
          runtime.cancelPointer = null;
          runtime.closeMenu?.();
          runtime.closeMenu = null;
          runtime.activeDrag?.preview.remove();
          runtime.activeDrag?.indicator.remove();
          runtime.activeDrag = null;
          runtime.activeRowResize = null;
          removeTableDragStatus(view);
          hovered = null;
        },
      };
    },
  });
}
