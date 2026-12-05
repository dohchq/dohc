// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addMonths } from "date-fns/addMonths";
import { format } from "date-fns/format";

// jsdom cannot lay out react-big-calendar's month grid, so a real pointer
// drag has nothing to hit-test against. The addon mock renders the real
// Calendar plus one drop trigger per event that reports a drop two days
// later, which exercises everything this package owns: event mapping and
// the drop-to-change wiring. The real drag runs in the desktop e2e
// walkthrough.
vi.mock("react-big-calendar/lib/addons/dragAndDrop", async () => {
  const { createElement, Fragment } = await import("react");
  const { addDays: shift } = await import("date-fns/addDays");
  interface MockEvent {
    record: { id: string };
    start: Date;
    end: Date;
  }
  interface MockProps {
    events?: MockEvent[];
    onEventDrop?: (args: { event: MockEvent; start: Date; end: Date }) => void;
  }
  return {
    default: (CalendarComponent: React.ComponentType<object>) =>
      function MockDnDCalendar(props: MockProps) {
        return createElement(
          Fragment,
          null,
          createElement(CalendarComponent, props),
          props.events?.map((event) =>
            createElement("button", {
              key: event.record.id,
              type: "button",
              "data-testid": `drop-${event.record.id}`,
              onClick: () =>
                props.onEventDrop?.({
                  event,
                  start: shift(event.start, 2),
                  end: shift(event.end, 2),
                }),
            }),
          ),
        );
      },
  };
});

import { CalendarView } from "./CalendarView";
import {
  flaggedValue,
  indexedValue,
  makeRecord,
  makeSchema,
  statusStore,
  V1_FIELDS,
} from "../testSupport";

afterEach(() => {
  cleanup();
});

const AUGUST = new Date(2026, 7, 15);

function makeRecords() {
  return [
    makeRecord("rec-dated", [
      indexedValue("title", "Book flights"),
      indexedValue("due", "2026-08-10"),
    ]),
    makeRecord("rec-invalid", [
      indexedValue("title", "Bad date"),
      flaggedValue("due", "not-a-date", "invalid-date"),
    ]),
    makeRecord("rec-undated", [indexedValue("title", "No date yet")]),
  ];
}

describe("CalendarView", () => {
  it("renders an event for each record with a valid keyed date", () => {
    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
      />,
    );
    expect(screen.getByText("Book flights")).toBeDefined();
  });

  it("does not render records whose keyed date is invalid or missing", () => {
    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
      />,
    );
    expect(screen.queryByText("Bad date")).toBeNull();
    expect(screen.queryByText("No date yet")).toBeNull();
  });

  it("emits the date change when an event is dropped on another day", () => {
    const onCellChange = vi.fn();
    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        onCellChange={onCellChange}
      />,
    );
    fireEvent.click(screen.getByTestId("drop-rec-dated"));
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-dated",
      recordPath: "tasks/rec-dated.md",
      field: "due",
      value: "2026-08-12",
    });
  });

  it("draws an event at its change's date with a still mark, and takes a drop back to the stored day", () => {
    const { store, set } = statusStore();
    const onCellChange = vi.fn();
    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        cellStatuses={store}
        onCellChange={onCellChange}
      />,
    );
    set({
      "rec-dated:due": { state: "waiting", value: "2026-08-08", reason: "Waiting for the file." },
    });
    expect(document.querySelector('[data-cell-status="waiting"]')?.textContent).toBe(
      "Waiting for the file.",
    );
    fireEvent.click(screen.getByTestId("drop-rec-dated"));
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-dated",
      recordPath: "tasks/rec-dated.md",
      field: "due",
      value: "2026-08-10",
    });
  });

  it("re-renders from the other field when rekeyed by prop", () => {
    const schema = makeSchema([...V1_FIELDS, { name: "shipped", type: "date" }]);
    const records = [
      makeRecord("rec-due", [indexedValue("title", "Due only"), indexedValue("due", "2026-08-10")]),
      makeRecord("rec-shipped", [
        indexedValue("title", "Shipped only"),
        indexedValue("shipped", "2026-08-20"),
      ]),
    ];
    const { rerender } = render(
      <CalendarView schema={schema} records={records} dateField="due" defaultDate={AUGUST} />,
    );
    expect(screen.getByText("Due only")).toBeDefined();
    expect(screen.queryByText("Shipped only")).toBeNull();

    rerender(
      <CalendarView schema={schema} records={records} dateField="shipped" defaultDate={AUGUST} />,
    );
    expect(screen.queryByText("Due only")).toBeNull();
    expect(screen.getByText("Shipped only")).toBeDefined();
  });

  it("shows the empty state when the collection has no records", () => {
    render(<CalendarView schema={makeSchema()} records={[]} dateField="due" />);
    expect(screen.getByText("No records in this Collection yet.")).toBeDefined();
  });

  it("moves a month at a time with the arrows and back with Today", () => {
    const onNavigate = vi.fn<(date: Date) => void>();
    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        onNavigate={onNavigate}
      />,
    );
    expect(screen.getByText("August 2026")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect(screen.getByText("September 2026")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByText("July 2026")).toBeDefined();
    expect(onNavigate.mock.calls.map(([date]) => date.getMonth())).toEqual([8, 7, 6]);
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    expect(onNavigate.mock.calls.at(-1)?.[0].toDateString()).toBe(new Date().toDateString());
  });

  it("offers to go to the month of the nearest record from an empty month", () => {
    const records = [
      makeRecord("rec-may", [indexedValue("title", "May trip"), indexedValue("due", "2026-05-02")]),
      makeRecord("rec-oct", [
        indexedValue("title", "October trip"),
        indexedValue("due", "2026-10-20"),
      ]),
    ];
    render(
      <CalendarView schema={makeSchema()} records={records} dateField="due" defaultDate={AUGUST} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to October 2026" }));
    expect(screen.getByText("October trip")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Go to/ })).toBeNull();
  });

  it("opens on the nearest record's month when this month has none, and stays where a person goes", () => {
    const today = new Date();
    const later = new Date(today.getFullYear() + 1, today.getMonth(), 15);
    const month = format(later, "MMMM yyyy");
    const records = [
      makeRecord("rec-later", [
        indexedValue("title", "Next year"),
        indexedValue("due", format(later, "yyyy-MM-dd")),
      ]),
    ];
    const { rerender } = render(
      <CalendarView
        schema={makeSchema()}
        records={[]}
        dateField="due"
        onNewRecord={() => undefined}
      />,
    );
    expect(screen.getByText(format(today, "MMMM yyyy"))).toBeDefined();
    rerender(<CalendarView schema={makeSchema()} records={records} dateField="due" />);
    expect(screen.getByText(month)).toBeDefined();
    expect(screen.getByText("Next year")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    rerender(<CalendarView schema={makeSchema()} records={[...records]} dateField="due" />);
    expect(screen.getByRole("button", { name: `Go to ${month}` })).toBeDefined();
  });

  it("opens on today's month when it has a record", () => {
    const today = new Date();
    render(
      <CalendarView
        schema={makeSchema()}
        records={[
          makeRecord("rec-now", [
            indexedValue("title", "Now"),
            indexedValue("due", format(today, "yyyy-MM-dd")),
          ]),
          makeRecord("rec-old", [indexedValue("title", "Old"), indexedValue("due", "2001-01-01")]),
        ]}
        dateField="due"
      />,
    );
    expect(screen.getByText(format(today, "MMMM yyyy"))).toBeDefined();
    expect(screen.getByText("Now")).toBeDefined();
  });

  it("waits for every page before it picks a month, and never overrides a month a person chose", () => {
    const today = new Date();
    const older = makeRecord("rec-old", [
      indexedValue("title", "Old"),
      indexedValue("due", "2001-01-01"),
    ]);
    const now = makeRecord("rec-now", [
      indexedValue("title", "Now"),
      indexedValue("due", format(today, "yyyy-MM-dd")),
    ]);
    const view = (records: ReturnType<typeof makeRecord>[], recordsPending: boolean) => (
      <CalendarView
        schema={makeSchema()}
        records={records}
        dateField="due"
        recordsPending={recordsPending}
      />
    );
    const { rerender, unmount } = render(view([older], true));
    expect(screen.getByText(format(today, "MMMM yyyy"))).toBeDefined();
    rerender(view([older, now], false));
    expect(screen.getByText(format(today, "MMMM yyyy"))).toBeDefined();
    expect(screen.getByText("Now")).toBeDefined();
    unmount();

    const undated = makeRecord("rec-undated", [indexedValue("title", "Someday")]);
    const later = render(view([undated], false));
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    const chosen = format(addMonths(today, 1), "MMMM yyyy");
    later.rerender(view([undated, older], false));
    expect(screen.getByText(chosen)).toBeDefined();
  });

  it("makes no offer when the month grid already shows a record", () => {
    // 1 August 2026 is a Saturday, so the August grid starts on 26 July.
    const records = [
      makeRecord("rec-july", [
        indexedValue("title", "Late July"),
        indexedValue("due", "2026-07-27"),
      ]),
    ];
    render(
      <CalendarView schema={makeSchema()} records={records} dateField="due" defaultDate={AUGUST} />,
    );
    expect(screen.getByText("Late July")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Go to/ })).toBeNull();
  });

  it("measures from the grid's last day, so a record one day before it beats one two days after", () => {
    // The August 2026 grid runs from 26 July to 5 September.
    render(
      <CalendarView
        schema={makeSchema()}
        records={[]}
        dateField="due"
        date={AUGUST}
        onNavigate={() => undefined}
        nearbyDates={["2026-09-07", "2026-07-25"]}
      />,
    );
    expect(screen.getByRole("button", { name: "Go to July 2026" })).toBeDefined();
  });

  it("offers the later record on a tie", () => {
    render(
      <CalendarView
        schema={makeSchema()}
        records={[]}
        dateField="due"
        date={AUGUST}
        onNavigate={() => undefined}
        nearbyDates={["2026-07-24", "2026-09-07"]}
      />,
    );
    expect(screen.getByRole("button", { name: "Go to September 2026" })).toBeDefined();
  });

  it("offers the nearest of the dates a querying host found outside the month", () => {
    const onNavigate = vi.fn<(date: Date) => void>();
    render(
      <CalendarView
        schema={makeSchema()}
        records={[]}
        dateField="due"
        date={AUGUST}
        onNavigate={onNavigate}
        nearbyDates={["2025-12-30", "2026-11-03"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to November 2026" }));
    expect(onNavigate.mock.calls[0]?.[0].toDateString()).toBe(new Date(2026, 10, 3).toDateString());
  });

  it("marks the entry of the record the host shows open, and no other", () => {
    const records = makeRecords();
    const { container } = render(
      <CalendarView
        schema={makeSchema()}
        records={records}
        dateField="due"
        defaultDate={AUGUST}
        openRecordId={records[0]!.id}
      />,
    );
    const marked = [...container.querySelectorAll(".rbc-event")].filter((entry) =>
      entry.classList.contains("ring-accent"),
    );
    expect(marked).toHaveLength(1);
    expect(marked[0]!.textContent).toBe("Book flights");
  });

  it("offers New record on each day where a record can be created, by the day's date, and on no day otherwise", () => {
    const onNewRecord = vi.fn();
    const view = render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        onNewRecord={onNewRecord}
      />,
    );
    const days = screen.getAllByRole("button", { name: /^New record on / });
    expect(days.length).toBe(42);
    expect(days.every((day) => day.tabIndex === 0)).toBe(true);
    const day = screen.getByRole("button", { name: "New record on August 20, 2026" });
    day.focus();
    expect(document.activeElement).toBe(day);
    fireEvent.click(day);
    expect(onNewRecord).toHaveBeenCalledExactlyOnceWith("2026-08-20");
    expect(day.parentElement?.textContent).toBe("20");

    view.rerender(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
      />,
    );
    expect(screen.queryAllByRole("button", { name: /^New record on / })).toEqual([]);
  });

  it("emits the event's record when the event is selected", () => {
    const onOpenRecord = vi.fn();
    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        onOpenRecord={onOpenRecord}
      />,
    );
    fireEvent.click(screen.getByText("Book flights"));
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "rec-dated", path: "tasks/rec-dated.md" }),
    );
  });

  it("supports host-controlled viewMode so Week persists across remounts", () => {
    const onViewModeChange = vi.fn();
    const first = render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        viewMode="month"
        onViewModeChange={onViewModeChange}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Week" }));
    expect(onViewModeChange).toHaveBeenCalledExactlyOnceWith("week");
    first.unmount();

    render(
      <CalendarView
        schema={makeSchema()}
        records={makeRecords()}
        dateField="due"
        defaultDate={AUGUST}
        viewMode="week"
        onViewModeChange={onViewModeChange}
      />,
    );
    expect(screen.getByRole("radio", { name: "Week" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: "Next week" })).toBeDefined();
    expect(screen.getByText("9 Sun")).toBeDefined();
  });
});
