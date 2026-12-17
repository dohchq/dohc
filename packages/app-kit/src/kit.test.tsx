// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Button, DateField, Field, Input, Modal } from "./ui";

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
