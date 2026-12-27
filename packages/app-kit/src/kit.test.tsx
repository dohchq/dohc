// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { LineChart, BarChart, DonutChart } from "./charts";
import { parseCents, formatCents } from "./money";
import { Button, DateField, Field, Input, Modal } from "./ui";

afterEach(cleanup);

it("reads back thousands grouped with a period for zero-decimal currencies", () => {
  const options = { currency: "JPY", locale: "de-DE" };
  expect(parseCents(formatCents(1234, options), options)).toBe(1234);
  expect(parseCents("1.23", options)).toBeNull();
});

it("keeps a dialog open when a drag ends outside it", () => {
  let count = 0;
  render(
    <Modal open title="Edit" onClose={() => count++}>
      Content
    </Modal>,
  );
  const dialog = screen.getByRole("dialog"),
    backdrop = dialog.parentElement!;
  fireEvent.pointerDown(dialog);
  fireEvent.pointerUp(backdrop);
  fireEvent.click(backdrop);
  expect(count).toBe(0);
  fireEvent.pointerDown(backdrop);
  fireEvent.pointerUp(backdrop);
  fireEvent.click(backdrop);
  expect(count).toBe(1);
});

const points = [
  { label: "First", value: 1, color: "red" },
  { label: "Second", value: 2, color: "blue" },
];
it.each(["horizontal", "vertical"] as const)(
  "matches %s bar colors through keyboard navigation",
  (orientation) => {
    const { container } = render(<BarChart data={points} orientation={orientation} />);
    const chart = screen.getByRole("group");
    fireEvent.focus(chart);
    const color = () =>
      container.querySelector<HTMLElement>(".kit-chart-tooltip .kit-chart-swatch")?.style
        .background;
    expect(color()).toBe("red");
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(color()).toBe("blue");
    fireEvent.blur(chart);
    expect(color()).toBeUndefined();
  },
);

it("retains legends, labels, and end selection", () => {
  const { container, rerender } = render(
    <LineChart
      labels={["First", "Second"]}
      series={[
        { name: "one", values: [1, 2] },
        { name: "two", values: [2, 3] },
      ]}
    />,
  );
  fireEvent.focus(screen.getByRole("group"));
  fireEvent.keyDown(screen.getByRole("group"), { key: "End" });
  expect(container.querySelector(".kit-chart-tooltip")?.textContent).toContain("Second");
  expect(container.querySelectorAll(".kit-chart-legend-item")).toHaveLength(4);
  rerender(<DonutChart data={points} />);
  fireEvent.focus(screen.getByRole("group"));
  fireEvent.keyDown(screen.getByRole("group"), { key: "End" });
  expect(container.querySelector("[aria-live]")?.textContent).toContain("Second");
});

describe("dohc/ui", () => {
  it.each([
    ["toggles open", false],
    ["mounts already open", true],
  ])(
    "keeps focus on an autoFocus field in a Modal that %s and returns it to the trigger on close",
    (_, mountOpen) => {
      function Harness() {
        const [open, setOpen] = useState(false);
        const modal = (
          <Modal open={mountOpen || open} title="New note" onClose={() => setOpen(false)}>
            <Input aria-label="Note" autoFocus />
          </Modal>
        );
        return (
          <>
            <Button onClick={() => setOpen(true)}>Add note</Button>
            {mountOpen ? open && modal : modal}
          </>
        );
      }
      render(<Harness />);
      const trigger = screen.getByRole("button", { name: "Add note" });
      trigger.focus();
      fireEvent.click(trigger);
      expect(document.activeElement).toBe(screen.getByLabelText("Note"));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    },
  );
});

describe("DateField", () => {
  function Harness({ min, max }: { min?: string; max?: string }) {
    const [value, setValue] = useState("");
    return (
      <form data-testid="form">
        <Field label="Paid on" htmlFor="paid" hint="The bank date">
          <DateField id="paid" value={value} onChange={setValue} min={min} max={max} />
        </Field>
        <output>{value || "none"}</output>
      </form>
    );
  }
  const field = () => screen.getByLabelText<HTMLInputElement>("Paid on");
  const stored = () => screen.getByRole("status").textContent;

  it("stores only real ISO dates inside its bounds, and blocks the form otherwise", () => {
    render(<Harness min="2026-01-10" max="2026-12-31" />);
    expect(field().getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.change(field(), { target: { value: "2026-02-14" } });
    expect(stored()).toBe("2026-02-14");
    expect(field().validity.valid).toBe(true);

    fireEvent.change(field(), { target: { value: "2026-02-30" } });
    expect(stored()).toBe("none");
    expect(field().value).toBe("2026-02-30");
    expect(field().validationMessage).toBe("Enter a date as YYYY-MM-DD");
    expect(field().getAttribute("aria-invalid")).toBeNull();
    fireEvent.blur(field());
    expect(field().getAttribute("aria-invalid")).toBe("true");

    fireEvent.change(field(), { target: { value: "2026-01-02" } });
    expect(stored()).toBe("none");
    expect(field().validationMessage).toBe("Enter a date from 2026-01-10 to 2026-12-31");
    expect((screen.getByTestId("form") as HTMLFormElement).checkValidity()).toBe(false);
  });
});
