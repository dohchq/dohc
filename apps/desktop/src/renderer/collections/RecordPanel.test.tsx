// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordPanel } from "./RecordPanel";

afterEach(cleanup);

describe("the record panel", () => {
  it("saves nothing from a name left untouched, so a name an app wrote while it was open stays", () => {
    const onNameChange = vi.fn();
    const panel = (nameText: string) => (
      <RecordPanel
        name="Alice"
        collectionName="People"
        width={380}
        onWidthChange={vi.fn()}
        onClose={vi.fn()}
        onNameChange={onNameChange}
        canRename
        nameText={nameText}
      />
    );
    const view = render(panel("Alice"));
    const record = within(screen.getByRole("complementary", { name: "Alice" }));
    const open = () => {
      fireEvent.click(within(record.getByRole("heading")).getByRole("button"));
      return record.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    };
    let input = open();
    view.rerender(panel("Alicia"));
    fireEvent.blur(input);
    input = open();
    view.rerender(panel("Alicja"));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNameChange).not.toHaveBeenCalled();
    expect(record.getByRole("heading").textContent).toBe("Alicja");
  });

  it("keeps the name being typed through a new read, and hands it to the host when the panel goes", () => {
    const onNameAbandoned = vi.fn(),
      onNameChange = vi.fn();
    function Host() {
      const [open, setOpen] = useState(true);
      const [name, setName] = useState("Alice");
      return (
        <>
          <button type="button" onClick={() => setName("Changed elsewhere")}>
            Read again
          </button>
          <button type="button" onClick={() => setOpen(false)}>
            Leave
          </button>
          {open ? (
            <RecordPanel
              name={name}
              collectionName="People"
              width={380}
              onWidthChange={vi.fn()}
              onClose={vi.fn()}
              canRename
              onNameChange={onNameChange}
              onNameAbandoned={onNameAbandoned}
              nameSeen={name}
            />
          ) : null}
        </>
      );
    }
    render(<Host />);
    fireEvent.click(within(screen.getByRole("heading")).getByRole("button"));
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    fireEvent.change(input, { target: { value: "Half typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Read again" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe(
      "Half typed",
    );
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(onNameAbandoned).toHaveBeenCalledExactlyOnceWith("Half typed", "Alice");
    expect(onNameChange).not.toHaveBeenCalled();
  });
});
