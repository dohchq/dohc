// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarView } from "./CalendarView";
import { indexedValue, makeRecord, makeSchema } from "../testSupport";

const schema = makeSchema([
  { name: "title", type: "text" },
  { name: "due", type: "date" },
]);
const sameDay = Array.from({ length: 6 }, (_, index) =>
  makeRecord(`rec-${index}`, [
    indexedValue("title", `Task ${index}`),
    indexedValue("due", "2026-03-11"),
  ]),
);
const undated = makeRecord("rec-undated", [indexedValue("title", "Someday")]);

// The month view fits as many entries in a day as its week row holds 20 px rows.
// jsdom lays nothing out, so each week row reports `rowHeight` and each inner row 20 px.
let rowHeight = 60;
const boundingRect = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");
let resized: ((height: number) => void) | null = null;

beforeEach(() => {
  rowHeight = 60;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const height = this.classList.contains("rbc-month-row")
      ? rowHeight
      : this.classList.contains("rbc-row")
        ? 20
        : 0;
    return DOMRect.fromRect({ width: 0, height });
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe() {
        resized = (height) =>
          this.callback(
            [{ contentRect: { height } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      disconnect() {
        resized = null;
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (boundingRect) Object.defineProperty(Element.prototype, "getBoundingClientRect", boundingRect);
});

describe("CalendarView", () => {
  it("opens the day's week from +N more", () => {
    const onNavigate = vi.fn();
    render(
      <CalendarView
        schema={schema}
        records={sameDay}
        dateField="due"
        defaultDate={new Date(2026, 2, 1)}
        onNavigate={onNavigate}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "+5 more" }));
    expect(screen.getByRole("radio", { name: "Week" }).getAttribute("aria-checked")).toBe("true");
    expect(onNavigate).toHaveBeenLastCalledWith(new Date(2026, 2, 11));
  });

  it("fits a day's entries again when the card grows", async () => {
    render(
      <CalendarView
        schema={schema}
        records={sameDay}
        dateField="due"
        defaultDate={new Date(2026, 2, 1)}
      />,
    );
    expect(screen.getByRole("button", { name: "+5 more" })).toBeTruthy();
    // The first size the observer reports is the one the calendar opened at.
    act(() => resized?.(400));
    expect(screen.getByRole("button", { name: "+5 more" })).toBeTruthy();
    rowHeight = 200;
    act(() => resized?.(800));
    await waitFor(() => expect(screen.queryByRole("button", { name: /more$/ })).toBeNull());
    expect(screen.getByText("Task 5")).toBeTruthy();
  });

  it("closes the undated list on Escape without letting an ancestor see it", () => {
    const ancestorEscape = vi.fn();
    render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") ancestorEscape();
        }}
      >
        <CalendarView
          schema={schema}
          records={[...sameDay, undated]}
          dateField="due"
          defaultDate={new Date(2026, 2, 1)}
        />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "1 without a date" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Records without a date" })).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Records without a date" })).toBeNull();
    expect(ancestorEscape).not.toHaveBeenCalled();
    // With the list closed, Escape goes on to the ancestor as before.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(ancestorEscape).toHaveBeenCalledOnce();
  });
});
