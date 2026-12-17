// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalOverlays } from "../Overlay";
import { Menu, type MenuEntry, type MenuItem } from "./Menu";

function Harness(props: {
  items: readonly MenuEntry[];
  closeOnPick?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button">Elsewhere</button>
      <Menu
        label="Row actions"
        testId="row-menu"
        open={open}
        onOpenChange={setOpen}
        closeOnPick={props.closeOnPick}
        items={props.items}
      >
        {props.children}
      </Menu>
    </div>
  );
}

const rename = vi.fn();
const remove = vi.fn();
const items: MenuItem[] = [
  { id: "rename", label: "Rename", onSelect: rename },
  { id: "duplicate", label: "Duplicate", onSelect: vi.fn() },
  { id: "delete", label: "Delete", onSelect: remove, disabled: true },
];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Menu", () => {
  it("opens on the trigger, focuses the first row, and closes on Escape with focus back on the trigger", async () => {
    const user = userEvent.setup();
    render(<Harness items={items} />);
    const trigger = screen.getByRole("button", { name: "Row actions" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await user.click(trigger);
    expect(screen.getByRole("menu", { name: "Row actions" })).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Rename" }));

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps a disabled row reachable but never picks it", async () => {
    const user = userEvent.setup();
    render(<Harness items={items} />);
    await user.click(screen.getByTestId("row-menu"));
    const disabled = screen.getByRole("menuitem", { name: "Delete" });
    expect(disabled.getAttribute("aria-disabled")).toBe("true");

    await user.keyboard("{End}{Enter}");
    expect(remove).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeNull();
    await user.click(disabled);
    expect(remove).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeNull();
  });

  // The canvas plane's transform is the containing block for a fixed list, so
  // window coordinates would land the list away from its trigger.
  it("opens over the page on the canvas, and in place elsewhere", async () => {
    const user = userEvent.setup();
    const page = render(<Harness items={items} />);
    await user.click(screen.getByTestId("row-menu"));
    expect(screen.getByRole("menu").getAttribute("popover")).toBeNull();
    await user.keyboard("{Escape}");
    page.unmount();

    render(
      <PortalOverlays.Provider value>
        <Harness items={items} />
      </PortalOverlays.Provider>,
    );
    await user.click(screen.getByTestId("row-menu"));
    // jsdom has no top layer, so the open list reads as hidden to role queries.
    expect(screen.getByRole("menu", { hidden: true }).getAttribute("popover")).toBe("manual");
  });
});
