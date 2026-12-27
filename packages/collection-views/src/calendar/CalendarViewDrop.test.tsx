// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CalendarRecordEvent } from "./CalendarView";
import { indexedValue, makeRecord, makeSchema, statusStore } from "../testSupport";

type Calendar = {
  components: { month: { dateHeader: React.ComponentType<{ date: Date; label: string }> } };
  events: CalendarRecordEvent[];
  onEventDrop: (args: { event: CalendarRecordEvent; start: Date; end: Date }) => void;
};
let calendar!: Calendar;
vi.mock("react-big-calendar/lib/addons/dragAndDrop", () => ({
  default: () => (props: Calendar) => {
    calendar = props;
    return null;
  },
}));
const { CalendarView } = await import("./CalendarView");
afterEach(cleanup);
it("names a dated record with an empty title", () => {
  render(
    <CalendarView
      schema={makeSchema()}
      records={[makeRecord("fair", [indexedValue("title", ""), indexedValue("due", "2026-03-10")])]}
      dateField="due"
    />,
  );
  expect(calendar.events[0]?.title).toBe("fair");
});

it("does not revive a title cleared while offline", () => {
  const { store } = statusStore({
    "fair:title": { state: "waiting", value: null, reason: "Offline" },
  });
  render(
    <CalendarView
      schema={makeSchema()}
      cellStatuses={store}
      records={[
        makeRecord("fair", [indexedValue("title", "Previous"), indexedValue("due", "2026-03-10")]),
      ]}
      dateField="due"
    />,
  );
  expect(calendar.events[0]?.title).toBe("fair");
});

it.each([0, 10000])("offers no new record or move to a spillover in year %i", (year) => {
  const create = vi.fn(),
    change = vi.fn();
  render(
    <CalendarView
      schema={makeSchema()}
      records={[makeRecord("fair", [indexedValue("due", "2026-03-10")])]}
      dateField="due"
      onNewRecord={create}
      onCellChange={change}
    />,
  );
  const Header = calendar.components.month.dateHeader;
  const spill = new Date(2026, 0, 1);
  spill.setFullYear(year, year === 0 ? 11 : 0, year === 0 ? 31 : 1);
  const day = render(<Header date={spill} label={String(spill.getDate())} />);
  expect.soft(screen.queryByTitle("New record")).toBeNull();
  const adjacent = new Date(2026, 1, 28);
  day.rerender(<Header date={adjacent} label="28" />);
  fireEvent.click(screen.getByTitle("New record"));
  expect(create).toHaveBeenCalledWith("2026-02-28");
  const drop = (start: Date) =>
    calendar.onEventDrop({ event: calendar.events[0]!, start, end: start });
  drop(spill);
  expect.soft(change).not.toHaveBeenCalled();
  drop(adjacent);
  expect(change).toHaveBeenCalledWith(expect.objectContaining({ value: "2026-02-28" }));
});
it("says which date a record had when it was picked up, though another came meanwhile", () => {
  const change = vi.fn();
  const view = (due: string) => (
    <CalendarView
      schema={makeSchema([
        { name: "title", type: "text" },
        { name: "due", type: "date" },
      ])}
      records={[makeRecord("fair", [indexedValue("title", "Fair"), indexedValue("due", due)])]}
      dateField="due"
      onCellChange={change}
    />
  );
  const { rerender } = render(view("2026-03-10"));
  // The calendar keeps the event it picked up until the drop.
  const picked = calendar.events[0]!;
  rerender(view("2026-03-12"));
  const to = new Date(2026, 2, 14);
  calendar.onEventDrop({ event: picked, start: to, end: to });
  expect(change).toHaveBeenCalledWith(
    expect.objectContaining({ recordId: "fair", value: "2026-03-14", openedOn: "2026-03-10" }),
  );
});
