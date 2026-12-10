// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForDismiss, useDismiss } from "./useDismiss";

function Menu() {
  const [open, setOpen] = useState(true);
  const container = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useDismiss({ open, container, trigger, onClose: () => setOpen(false) });
  return (
    <div>
      <button type="button">Elsewhere</button>
      <div ref={container}>
        <button ref={trigger} type="button" onClick={() => setOpen((value) => !value)}>
          Trigger
        </button>
        {open ? (
          <div role="menu">
            <button type="button" onClick={() => setOpen(false)}>
              Item
            </button>
            <span>Label</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

afterEach(cleanup);

describe("useDismiss", () => {
  it("closes on a press outside, and stays open for a press inside", () => {
    render(<Menu />);
    fireEvent.pointerDown(screen.getByText("Label"));
    expect(screen.queryByRole("menu")).not.toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes when focus moves outside, and stays open while it moves inside", () => {
    render(<Menu />);
    const item = screen.getByRole("button", { name: "Item" });
    fireEvent.focusOut(screen.getByRole("button", { name: "Trigger" }), { relatedTarget: item });
    expect(screen.queryByRole("menu")).not.toBeNull();
    fireEvent.focusOut(item, { relatedTarget: screen.getByRole("button", { name: "Elsewhere" }) });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("takes Escape only while focus is inside, and returns focus to the trigger", async () => {
    render(<Menu />);
    const escape = fireEvent.keyDown(document.body, { key: "Escape" });
    expect(escape).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeNull();

    const item = screen.getByRole("button", { name: "Item" });
    item.focus();
    fireEvent.keyDown(item, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Trigger" })),
    );
  });
});

it("forgets a press outside that the browser cancels", async () => {
  render(<Menu />);
  const trigger = screen.getByRole("button", { name: "Trigger" });
  fireEvent.pointerDown(document.body);
  fireEvent.pointerCancel(document.body);
  trigger.blur();
  fireEvent.pointerUp(document.body);
  expect(document.activeElement).toBe(document.body);
});

describe("listenForDismiss", () => {
  function mount(root: ParentNode = document.body) {
    const trigger = document.createElement("button");
    trigger.textContent = "Grip";
    const menu = document.createElement("div");
    menu.tabIndex = -1;
    const row = document.createElement("button");
    menu.append(row);
    const elsewhere = document.createElement("button");
    root.append(trigger, menu);
    document.body.append(elsewhere);
    const onClose = vi.fn();
    const stop = listenForDismiss({ menu, trigger: () => trigger, onClose });
    return { trigger, menu, row, elsewhere, onClose, stop };
  }
  afterEach(() => {
    document.body.replaceChildren();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "leaves an Escape that belongs to a composition ($isComposing, $keyCode)",
    (composing) => {
      const { row, onClose, stop } = mount();
      const escape = fireEvent.keyDown(row, { key: "Escape", ...composing });
      expect(onClose).not.toHaveBeenCalled();
      expect(escape).toBe(true);
      fireEvent.keyDown(row, { key: "Escape" });
      expect(onClose).toHaveBeenCalledExactlyOnceWith("escape");
      stop();
    },
  );

  it("knows its own presses inside an embedded editor's shadow root", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const { row, elsewhere, onClose, stop } = mount(host.attachShadow({ mode: "open" }));
    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(elsewhere);
    expect(onClose).toHaveBeenCalledWith("press");
    stop();
  });
});
