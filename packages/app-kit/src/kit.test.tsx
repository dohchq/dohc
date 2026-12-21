// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  Button,
  DateField,
  Field,
  Input,
  Modal,
  formatCompact,
  formatCurrency,
  formatDate,
  formatNumber,
  formatPercent,
} from "./ui";

afterEach(cleanup);

describe("dohc/ui", () => {
  it.each([
    ["toggles open", false, false],
    ["mounts already open", true, false],
    ["toggles open in StrictMode", false, true],
    ["mounts already open in StrictMode", true, true],
  ])(
    "keeps focus on an autoFocus field in a Modal that %s and returns it to the trigger on close",
    (_, mountOpen, strict) => {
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
      render(
        strict ? (
          <StrictMode>
            <Harness />
          </StrictMode>
        ) : (
          <Harness />
        ),
      );
      const trigger = screen.getByRole("button", { name: "Add note" });
      trigger.focus();
      fireEvent.click(trigger);
      expect(document.activeElement).toBe(screen.getByLabelText("Note"));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    },
  );

  it("respects defaultPrevented Escape in Modal and links description via aria-describedby", () => {
    let closed = false;
    render(
      <Modal
        open
        title="Delete record"
        description="This action moves the record to History."
        size="sm"
        onClose={() => {
          closed = true;
        }}
      >
        <p>Body</p>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "Delete record" });
    expect(dialog.className).toContain("kit-modal-sm");
    const descId = dialog.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)?.textContent).toBe(
      "This action moves the record to History.",
    );
    const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(closed).toBe(false);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closed).toBe(true);
  });
});

describe("DateField", () => {
  function Harness({ min, max, initial = "" }: { min?: string; max?: string; initial?: string }) {
    const [value, setValue] = useState(initial);
    return (
      <form data-testid="form">
        <Field label="Paid on" htmlFor="paid" hint="The bank date">
          <DateField id="paid" value={value} onChange={setValue} min={min} max={max} />
        </Field>
        <output>{value || "none"}</output>
        <Button onClick={() => setValue("2026-03-01")}>Reset</Button>
        <Button onClick={() => setValue("")}>Clear</Button>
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

describe("cached Intl formatters", () => {
  it("formats currency, numbers, percentages, compact numbers, and ISO dates consistently", () => {
    expect(formatCurrency(12.5, "USD", "en-US")).toBe("$12.50");
    expect(formatCurrency(1500, "USD", "en-US")).toBe("$1,500");
    expect(formatNumber(1234.567, { maximumFractionDigits: 1 })).toBe(
      new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(1234.567),
    );
    expect(formatPercent(0.256, 1)).toBe(
      new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(
        0.256,
      ),
    );
    expect(formatCompact(1500)).toBe(
      new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(
        1500,
      ),
    );
    expect(formatDate("2026-02-31")).toBe("2026-02-31");
    expect(formatDate("2026-12-22", "medium")).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(
        new Date(Date.UTC(2026, 11, 22)),
      ),
    );
  });

  it("preserves option types, inherited options, and invalid locale validation", () => {
    // Cache default locale first, then ensure empty locale still throws RangeError.
    formatCurrency(10, "USD");
    expect(() => formatCurrency(10, "USD", "")).toThrow(RangeError);

    // Distinct option value types must not collide in the cache key.
    expect(formatNumber(1234, { useGrouping: false })).toBe(
      new Intl.NumberFormat(undefined, { useGrouping: false }).format(1234),
    );
    expect(
      formatNumber(1234, {
        useGrouping: "false" as unknown as Intl.NumberFormatOptions["useGrouping"],
      }),
    ).toBe(
      new Intl.NumberFormat(undefined, {
        useGrouping: "false" as unknown as Intl.NumberFormatOptions["useGrouping"],
      }).format(1234),
    );

    // Inherited options bypass the plain-object cache and preserve native Intl behavior.
    const inherited = Object.create({ style: "percent" }) as Intl.NumberFormatOptions;
    expect(formatNumber(0.5, inherited)).toBe(
      new Intl.NumberFormat(undefined, inherited).format(0.5),
    );
  });
});
