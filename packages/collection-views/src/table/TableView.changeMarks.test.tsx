// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { indexedValue, makeRecord, makeSchema, virtualViewport } from "../testSupport";
import {
  TableView,
  type TableChangeMark,
  type TableChangeMarks,
  type TableRowChangeMark,
} from "./TableView";

virtualViewport();

const SCHEMA = makeSchema([
  { name: "title", type: "text" },
  { name: "status", type: "text" },
]);
const RECORDS = [
  makeRecord("rec-1", [indexedValue("title", "Ship change marks"), indexedValue("status", "Done")]),
  makeRecord("rec-2", [indexedValue("title", "Untouched task"), indexedValue("status", "Open")]),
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
