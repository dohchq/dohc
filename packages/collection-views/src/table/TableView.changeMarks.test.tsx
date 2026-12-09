// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import {
  TableView,
  type TableCellStatuses,
  type TableChangeMark,
  type TableChangeMarks,
  type TableRowChangeMark,
} from "./TableView";

const offsetDescriptors = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    value: 900,
  });
});

const SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
  views: [],
  fields: [
    { name: "title", type: "text" },
    { name: "status", type: "text" },
  ],
};

const RECORDS: CollectionRecord[] = [
  {
    id: "rec-1",
    path: "Tasks/a.md",
    conflicted: false,
    values: [
      {
        field: "title",
        value: "Ship change marks",
        validation: { status: "valid" },
        resolvedRelations: [],
      },
      { field: "status", value: "Done", validation: { status: "valid" }, resolvedRelations: [] },
    ],
  },
  {
    id: "rec-2",
    path: "Tasks/b.md",
    conflicted: false,
    values: [
      {
        field: "title",
        value: "Untouched task",
        validation: { status: "valid" },
        resolvedRelations: [],
      },
      { field: "status", value: "Open", validation: { status: "valid" }, resolvedRelations: [] },
    ],
  },
];

function makeMarks(
  cells: Record<string, TableChangeMark>,
  rows: Record<string, TableRowChangeMark>,
): TableChangeMarks {
  return {
    subscribe: () => () => undefined,
    getCell: (recordId, field) => cells[`${recordId}:${field}`],
    getRow: (recordId) => rows[recordId],
  };
}

afterEach(() => {
  cleanup();
  for (const [name, descriptor] of Object.entries(offsetDescriptors)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
});

describe("TableView inline change marks", () => {
  it("renders row bar, cell highlight, and opens diff popover on mark click without starting edit", () => {
    const onInspect = vi.fn();
    const onDismiss = vi.fn();
    const changeMarks = makeMarks(
      {
        "rec-1:status": {
          author: "Claude",
          actorKind: "agent",
          timeLabel: "2m ago",
          beforeText: "In progress",
          afterText: "Done",
          actionLabel: "View history",
          onInspect,
          onDismiss,
        },
      },
      {
        "rec-1": {
          author: "Claude",
          actorKind: "agent",
          timeLabel: "2m ago",
          summary: "Updated fields",
          onInspect,
          onDismiss,
        },
      },
    );

    render(
      <TableView
        schema={SCHEMA}
        records={RECORDS}
        onOpenRecord={vi.fn()}
        onCellChange={() => 1}
        changeMarks={changeMarks}
      />,
    );

    expect(document.querySelector('[data-row-changed="agent"]')).not.toBeNull();
    expect(document.querySelector('[data-cell-changed="agent"]')).not.toBeNull();

    const trigger = screen.getByTestId("table-change-mark");
    fireEvent.click(trigger);

    // Should NOT open a cell editor.
    expect(document.querySelector("[data-cell-editor]")).toBeNull();

    const popover = screen.getByTestId("table-change-mark-popover");
    expect(popover.textContent).toContain("Claude");
    expect(popover.textContent).toContain("In progress");
    expect(popover.textContent).toContain("Done");

    fireEvent.click(screen.getByTestId("table-change-mark-inspect"));
    expect(onInspect).toHaveBeenCalledTimes(1);

    // Reopen and dismiss.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("table-change-mark-dismiss"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard selection + Tab into the change overlay and prioritizes StatusMark on conflict", () => {
    const onInspect = vi.fn();
    const changeMarks = makeMarks(
      {
        "rec-1:status": {
          author: "Triage",
          actorKind: "automation",
          timeLabel: "1m ago",
          beforeText: "Open",
          afterText: "Done",
          onInspect,
        },
      },
      {},
    );
    const pendingStatus = {
      state: "pending" as const,
      value: "Done",
    };
    const statuses: TableCellStatuses = {
      subscribe: () => () => undefined,
      get: (recordId, field) =>
        recordId === "rec-1" && field === "status" ? pendingStatus : undefined,
    };

    const { rerender } = render(
      <TableView
        schema={SCHEMA}
        records={RECORDS}
        cellStatuses={statuses}
        changeMarks={changeMarks}
      />,
    );

    // StatusMark wins the trailing slot while a save is pending.
    expect(screen.queryByTestId("table-change-mark")).toBeNull();
    expect(document.querySelector('[data-cell-status="pending"]')).not.toBeNull();

    // Without a conflicting status, keyboard selection shows the change overlay and Tab reaches its button.
    rerender(<TableView schema={SCHEMA} records={RECORDS} changeMarks={changeMarks} />);
    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" }); // selects (0, 0)
    fireEvent.keyDown(grid, { key: "ArrowRight" }); // selects (0, 1) -> rec-1:status

    expect(screen.getByTestId("table-change-mark-popover")).toBeTruthy();
    fireEvent.keyDown(grid, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("table-change-mark-inspect"));

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(grid);
  });

  it("dismisses a clicked cell popover on Escape from the trigger, outside click, or clicking another cell, and opens even when another cell holds a status note", () => {
    const changeMarks = makeMarks(
      {
        "rec-2:status": {
          author: "Claude",
          actorKind: "agent",
          timeLabel: "1m ago",
          beforeText: "Draft",
          afterText: "Open",
          onInspect: vi.fn(),
        },
      },
      {},
    );
    const unconfirmedStatus = {
      state: "unconfirmed" as const,
      value: "Done",
      reason: "Could not save",
      retry: vi.fn(),
    };
    const statuses: TableCellStatuses = {
      subscribe: () => () => undefined,
      get: (recordId, field) =>
        recordId === "rec-1" && field === "status" ? unconfirmedStatus : undefined,
    };

    render(
      <TableView
        schema={SCHEMA}
        records={RECORDS}
        cellStatuses={statuses}
        changeMarks={changeMarks}
      />,
    );

    const grid = screen.getByRole("grid");
    // Select rec-1:status so its status note is visible.
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(document.querySelector('[data-cell-note="unconfirmed"]')).not.toBeNull();

    // Clicking rec-2:status change mark still opens its popover.
    const trigger = screen.getByTestId("table-change-mark");
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByTestId("table-change-mark-popover")).toBeTruthy();

    // Pressing Escape while focus is on the trigger button dismisses the popover.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByTestId("table-change-mark-popover")).toBeNull();

    // Reopen and dismiss via outside pointerdown.
    fireEvent.click(trigger);
    expect(screen.getByTestId("table-change-mark-popover")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("table-change-mark-popover")).toBeNull();

    // Reopen and dismiss by clicking another cell.
    fireEvent.click(trigger);
    expect(screen.getByTestId("table-change-mark-popover")).toBeTruthy();
    const cells = screen.getAllByRole("gridcell");
    fireEvent.click(cells[0]!);
    expect(screen.queryByTestId("table-change-mark-popover")).toBeNull();
  });

  it("keeps the change-mark button clickable alongside a non-pending cell status", () => {
    const changeMarks = makeMarks(
      {
        "rec-1:status": {
          author: "Claude",
          actorKind: "agent",
          timeLabel: "1m ago",
          beforeText: "Open",
          afterText: "Done",
          onInspect: vi.fn(),
        },
      },
      {},
    );
    const unconfirmedStatus = {
      state: "unconfirmed" as const,
      value: "Blocked",
      reason: "Could not save",
      retry: vi.fn(),
    };
    const statuses: TableCellStatuses = {
      subscribe: () => () => undefined,
      get: (recordId, field) =>
        recordId === "rec-1" && field === "status" ? unconfirmedStatus : undefined,
    };

    render(
      <TableView
        schema={SCHEMA}
        records={RECORDS}
        cellStatuses={statuses}
        changeMarks={changeMarks}
      />,
    );

    // Both the unconfirmed StatusMark and the change-mark button render on the same cell.
    expect(document.querySelector('[data-cell-status="unconfirmed"]')).not.toBeNull();
    const trigger = screen.getByTestId("table-change-mark");
    fireEvent.click(trigger);
    expect(screen.getByTestId("table-change-mark-popover")).toBeTruthy();
  });
});
