// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import "../observers.test-helper";
import { indexedValue, makeRecord, makeSchema, virtualViewport } from "../testSupport";
import { CalendarView } from "./CalendarView";

virtualViewport();

const dated = makeRecord("fair", [
  indexedValue("title", "Fair"),
  indexedValue("due", "2026-03-10"),
]);
const props = {
  schema: makeSchema(),
  dateField: "due",
  records: [dated, makeRecord("plan", [indexedValue("title", "Plan")])],
  defaultDate: new Date(2026, 2, 10),
};

it.each(["month", "week"] as const)(
  "offers a native button only for records that open in %s",
  (viewMode) => {
    const open = vi.fn();
    const { rerender } = render(
      <CalendarView {...props} viewMode={viewMode} onOpenRecord={open} />,
    );
    const entry = screen.getByRole("button", { name: "Fair" });
    expect(entry.tagName).toBe("BUTTON");
    entry.focus();
    expect(document.activeElement).toBe(entry);
    fireEvent.click(entry, { detail: 0 });
    expect(open).toHaveBeenCalledExactlyOnceWith(dated);
    rerender(<CalendarView {...props} viewMode={viewMode} />);
    expect(screen.queryByRole("button", { name: "Fair" })).toBeNull();
    expect(screen.getByText("Fair")).toBeTruthy();
  },
);

it("moves focus and the single calendar view tab stop with the arrow keys", () => {
  render(<CalendarView {...props} />);
  const month = screen.getByRole("radio", { name: "Month" });
  const week = screen.getByRole("radio", { name: "Week" });
  month.focus();
  fireEvent.keyDown(month, { key: "ArrowRight" });
  expect(document.activeElement).toBe(week);
  expect(week.getAttribute("aria-checked")).toBe("true");
  expect([month.tabIndex, week.tabIndex]).toEqual([-1, 0]);
  fireEvent.keyDown(week, { key: "ArrowDown" });
  expect(document.activeElement).toBe(month);
  expect([month.tabIndex, week.tabIndex]).toEqual([0, -1]);
});

it("keeps the undated list open on an inside press and returns focus on Escape in a shadow root", () => {
  const { container } = render(<div />);
  const root = container.attachShadow({ mode: "open" });
  const mount = root.appendChild(document.createElement("div"));
  render(<CalendarView {...props} onOpenRecord={vi.fn()} />, { container: mount });
  const trigger = within(mount).getByRole("button", { name: "1 without a date" });
  fireEvent.click(trigger);
  const record = within(mount).getByRole("button", { name: "Plan" });
  fireEvent.pointerDown(record);
  expect(record.isConnected).toBe(true);
  record.focus();
  fireEvent.keyDown(record, { key: "Escape" });
  expect(within(mount).queryByRole("dialog")).toBeNull();
  expect(root.activeElement).toBe(trigger);
});
