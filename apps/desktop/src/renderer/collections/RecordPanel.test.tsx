// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordPanel, type RecordPanelProps } from "./RecordPanel";

const clientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
/** The width of the row the panel shares with its view, which jsdom reports as 0. */
function room(width: number): void {
  Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get: () => width });
}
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
  it("closes on Close and on Escape, after an open menu has taken its own Escape", () => {
    const view = setup({
      commands: [{ id: "delete", label: "Delete record…", onSelect: vi.fn() }],
    });
    fireEvent.click(view.in.getByRole("button", { name: "Close record" }));
    expect(view.onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(view.in.getByRole("button", { name: "Record actions" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Delete record…" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(view.onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(view.in.getByRole("button", { name: "Record actions" }), { key: "Escape" });
    expect(view.onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(screen.getByRole("button", { name: "Beside the panel" }), { key: "Escape" });
    expect(view.onClose).toHaveBeenCalledTimes(2);
  });

  it("changes the name in place by a cell's rules: Enter or a press away saves, Escape cancels, and the panel stays", () => {
    const onNameChange = vi.fn();
    const view = setup({ onNameChange, canRename: true, nameLabel: "Full name" });
    const open = () => {
      fireEvent.click(within(view.in.getByRole("heading")).getByRole("button", { name: "Alice" }));
      return view.in.getByRole<HTMLInputElement>("textbox", { name: "Full name" });
    };
    let input = open();
    expect(input.value).toBe("Alice");
    fireEvent.change(input, { target: { value: "Alicia" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNameChange).toHaveBeenCalledExactlyOnceWith("Alicia");
    expect(view.in.queryByRole("textbox")).toBeNull();
    expect(document.activeElement).toBe(within(view.in.getByRole("heading")).getByRole("button"));

    input = open();
    fireEvent.change(input, { target: { value: "Dropped" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(view.in.queryByRole("textbox")).toBeNull();
    expect(onNameChange).toHaveBeenCalledTimes(1);
    expect(view.onClose).not.toHaveBeenCalled();

    input = open();
    fireEvent.change(input, { target: { value: "By a press away" } });
    fireEvent.blur(input);
    expect(onNameChange).toHaveBeenLastCalledWith("By a press away");
    expect(onNameChange).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(open(), { key: "Enter" });
    expect(onNameChange).toHaveBeenCalledTimes(2);
  });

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
    expect(onNameAbandoned).toHaveBeenCalledExactlyOnceWith("Half typed");
    expect(onNameChange).not.toHaveBeenCalled();
  });

  it("says in one line why it cannot show a record, and offers Close", () => {
    const view = setup({
      unavailable: "This record is no longer in this Collection.",
      properties: <p>Fields</p>,
      onOpenAsPage: vi.fn(),
      commands: [{ id: "delete", label: "Delete record…", onSelect: vi.fn() }],
    });
    expect(view.in.getByRole("status").textContent).toBe(
      "This record is no longer in this Collection.",
    );
    expect(view.in.queryByText("Fields")).toBeNull();
    expect(view.in.queryByRole("heading")).toBeNull();
    expect(view.in.queryByRole("button", { name: "Record actions" })).toBeNull();
    expect(view.in.queryByRole("button", { name: "Open as page" })).toBeNull();
    fireEvent.click(view.in.getByRole("button", { name: "Close" }));
    expect(view.onClose).toHaveBeenCalledOnce();
  });

  it("resizes by keyboard within its bounds, which keep room for the view beside it", () => {
    room(1000);
    const view = setup();
    const handle = view.in.getByRole("separator", { name: "Resize record" });
    expect(handle.tabIndex).toBe(0);
    expect([
      handle.getAttribute("aria-valuemin"),
      handle.getAttribute("aria-valuemax"),
      handle.getAttribute("aria-valuenow"),
    ]).toEqual(["320", "640", "380"]);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(view.onWidthChange).toHaveBeenLastCalledWith(396);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(view.onWidthChange).toHaveBeenLastCalledWith(364);
    fireEvent.keyDown(handle, { key: "End" });
    expect(view.onWidthChange).toHaveBeenLastCalledWith(640);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(view.onWidthChange).toHaveBeenLastCalledWith(320);
    view.rerender({ width: 900 });
    expect(view.panel.style.width).toBe("640px");
  });
});
