// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import {
  TableView,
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

    const other = screen.getByText("Untouched task").closest('[role="gridcell"]')!;
    fireEvent.click(other);
    expect(other.getAttribute("aria-selected")).toBe("true");
    const trigger = screen.getByTestId("table-change-mark");
    fireEvent.click(trigger);

    // Should NOT open a cell editor.
    expect(document.querySelector("[data-cell-editor]")).toBeNull();

    const popover = screen.getByTestId("table-change-mark-popover");
    expect(other.getAttribute("aria-describedby")).toBeNull();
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
});
