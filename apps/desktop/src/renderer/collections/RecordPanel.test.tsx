// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordPanel, type RecordPanelProps } from "./RecordPanel";

const clientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
beforeEach(() => {
  Object.defineProperty(Element.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  if (clientWidth) Object.defineProperty(Element.prototype, "clientWidth", clientWidth);
});

function setup(overrides: Partial<RecordPanelProps> = {}) {
  const onClose = vi.fn(),
    onWidthChange = vi.fn();
  const props: RecordPanelProps = {
    name: "Alice",
    collectionName: "People",
    width: 380,
    onWidthChange,
    onClose,
    ...overrides,
  };
  const view = render(
    <div>
      <button type="button">Beside the panel</button>
      <RecordPanel {...props} />
    </div>,
  );
  const panel = screen.getByRole("complementary", { name: props.name || "Record" });
  return {
    onClose,
    onWidthChange,
    props,
    panel,
    in: within(panel),
    rerender: (next: Partial<RecordPanelProps>) =>
      view.rerender(
        <div>
          <button type="button">Beside the panel</button>
          <RecordPanel {...props} {...next} />
        </div>,
      ),
  };
}

describe("the record panel", () => {
  it("saves nothing from a name left untouched, so a name an app wrote while it was open stays", () => {
    const onNameChange = vi.fn();
    const view = setup({ onNameChange, canRename: true, nameText: "Alice" });
    const open = () => {
      fireEvent.click(within(view.in.getByRole("heading")).getByRole("button"));
      return view.in.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    };
    let input = open();
    view.rerender({ nameText: "Alicia" });
    fireEvent.blur(input);
    input = open();
    view.rerender({ nameText: "Alicja" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNameChange).not.toHaveBeenCalled();
    expect(view.in.getByRole("heading").textContent).toBe("Alicja");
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
