// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("ends a labelled group at a line", async () => {
    const user = userEvent.setup();
    render(<Harness items={[{ section: "View as" }, items[0]!, "separator", items[1]!]} />);
    await user.click(screen.getByTestId("row-menu"));
    const group = within(screen.getByRole("group", { name: "View as" }));
    expect(group.getByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(group.queryByRole("menuitem", { name: "Duplicate" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Duplicate" })).toBeTruthy();
  });

  it("opens a row's own rows in place, goes back, and starts over the next time", async () => {
    const user = userEvent.setup();
    const archive = vi.fn();
    const more: MenuItem = {
      id: "more",
      label: "More",
      onSelect: vi.fn(),
      items: [{ id: "archive", label: "Archive", onSelect: archive }],
    };
    render(<Harness items={[items[0]!, more]} />);
    const trigger = screen.getByRole("button", { name: "Row actions" });
    const names = () => screen.getAllByRole("menuitem").map((row) => row.textContent);
    await user.click(trigger);
    expect(names()).toEqual(["Rename", "More"]);

    await user.click(screen.getByRole("menuitem", { name: "More" }));
    expect(names()).toEqual(["Back", "Archive"]);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Archive" }));
    await user.click(screen.getByRole("menuitem", { name: "Back" }));
    expect(names()).toEqual(["Rename", "More"]);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "More" }));

    // By key, the first row it leads to is ready for the next Enter.
    await user.keyboard("m{Enter}{Enter}");
    expect(archive).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(trigger);
    expect(names()).toEqual(["Rename", "More"]);
    await user.keyboard("m{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Archive" }));
    await user.keyboard("{ArrowLeft}{ArrowRight}{ArrowLeft}");
    expect(names()).toEqual(["Rename", "More"]);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "More" }));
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
});
