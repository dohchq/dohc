// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useDismiss } from "./useDismiss";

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
});
