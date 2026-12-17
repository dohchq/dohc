// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalOverlays } from "../Overlay";
import {
  CollectionFrame,
  type CollectionFrameMenuSection,
  type CollectionFrameProps,
  type CollectionFrameTab,
  type CollectionFrameViews,
  Popover,
} from "./CollectionFrame";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const TABS: CollectionFrameTab[] = [
  { id: "all", name: "All tasks", kind: "table", saved: true },
  { id: "status", name: "By status", kind: "board", saved: true },
  { id: "schedule", name: "Schedule", kind: "calendar", saved: true },
];
const STATUS = { id: "status-field", name: "Status" };
const OWNER = { id: "owner-field", name: "Owner" };
const DUE = { id: "due-field", name: "Due" };

function savedViews(overrides: Partial<CollectionFrameViews> = {}): CollectionFrameViews {
  return {
    groupFields: [STATUS, OWNER],
    dateFields: [DUE],
    create: vi.fn(async () => null),
    rename: vi.fn(async () => null),
    remove: vi.fn(),
    ...overrides,
  };
}

const MENU: CollectionFrameMenuSection[] = [
  { label: "View", commands: [{ id: "fields", label: "Fields", onSelect: vi.fn() }] },
  { label: "Collection", commands: [{ id: "customize", label: "Customize…", onSelect: vi.fn() }] },
];

function Frame(props: Partial<CollectionFrameProps> & { onSelect?: (id: string) => void }) {
  const { onSelect, ...rest } = props;
  const [active, setActive] = useState(props.activeTabId ?? "all");
  return (
    <CollectionFrame
      name="Launch tracker"
      tabs={TABS}
      menuLabel="Collection actions"
      menu={MENU}
      {...rest}
      activeTabId={active}
      onSelectTab={(id) => {
        setActive(id);
        onSelect?.(id);
      }}
    >
      {props.children ?? <p>Records</p>}
    </CollectionFrame>
  );
}

const tab = (name: string) =>
  within(screen.getByTestId("collection-view-switcher")).getByRole("button", { name });
const addView = () => screen.getByRole("button", { name: "Add a view" });

describe("tabs for someone who cannot save views", () => {
  const LAYOUTS: CollectionFrameTab[] = [
    { id: "table", name: "Table", kind: "table" },
    { id: "board", name: "Board", kind: "board" },
    { id: "calendar", name: "Calendar", kind: "calendar" },
  ];

  it("switches between the tabs, with no +, no menu, and nothing to rename or delete", async () => {
    const onSelect = vi.fn();
    render(<Frame tabs={LAYOUTS} activeTabId="table" onSelect={onSelect} />);
    expect(screen.queryByRole("button", { name: "Add a view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View actions" })).toBeNull();
    fireEvent.contextMenu(tab("Board"));
    expect(screen.queryByRole("menu")).toBeNull();
    await userEvent.click(tab("Calendar"));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("calendar");
    expect(tab("Calendar").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("tabs the page holds, or takes away, while something is open", () => {
  it("closes a tab's menu and the popovers when the person can no longer save views", async () => {
    const user = userEvent.setup();
    const views = savedViews();
    const page = render(<Frame views={views} />);
    fireEvent.contextMenu(tab("Schedule"));
    expect(screen.getByRole("menu", { name: "View actions" })).toBeTruthy();
    page.rerender(<Frame />);
    expect(screen.queryByRole("menu")).toBeNull();
    page.rerender(<Frame views={views} />);
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(addView());
    page.rerender(<Frame />);
    expect(screen.queryByRole("dialog")).toBeNull();
    page.rerender(<Frame views={views} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "View actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    page.rerender(<Frame />);
    page.rerender(<Frame views={views} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

it("explains how to select and copy cells, returns focus on Escape and stays out of other views", async () => {
  const user = userEvent.setup();
  render(<Frame />);
  const help = screen.getByRole("button", { name: "Table shortcuts" });
  await user.click(help);
  const dialog = screen.getByRole("dialog", { name: "Table shortcuts" });
  expect(dialog.textContent).toContain("Select loaded cells");
  expect(dialog.textContent).toContain("Copy selection");
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(help);
  await user.click(tab("By status"));
  expect(screen.queryByRole("button", { name: "Table shortcuts" })).toBeNull();
});

// On the canvas, the plane's transform is the containing block for fixed
// panels, so the frame's menus and popovers draw over the page instead.
it("opens its menus and popovers over the page on the canvas", async () => {
  const user = userEvent.setup();
  render(
    <PortalOverlays.Provider value>
      <Frame views={savedViews()} />
    </PortalOverlays.Provider>,
  );
  await user.click(screen.getByRole("button", { name: "Collection actions" }));
  // jsdom has no top layer, so the open menu reads as hidden, and nameless, to role queries.
  const actions = document.querySelector('[role="menu"][aria-label="Collection actions"]');
  expect(actions?.getAttribute("popover")).toBe("manual");
  await user.keyboard("{Escape}");
  await user.click(addView());
  const adding = screen.getByRole("dialog", { name: "Add a view" });
  expect(adding.parentElement).toBe(document.body);
  // Its field still takes focus as it opens, so Escape reaches it.
  expect(adding.contains(document.activeElement)).toBe(true);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Table shortcuts" }));
  expect(screen.getByRole("dialog", { name: "Table shortcuts" }).parentElement).toBe(document.body);
});

// A list widget can sit anywhere on the canvas, so its Filter can be near the window's bottom.
it("opens a popover above its control when there is more room there", () => {
  const height = vi
    .spyOn(HTMLElement.prototype, "offsetHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "dialog" ? 180 : 0;
    });
  function Filter() {
    const anchor = useRef<HTMLButtonElement | null>(null);
    const [open, setOpen] = useState(false);
    return (
      <>
        <button
          ref={(button) => {
            anchor.current = button;
            if (button)
              button.getBoundingClientRect = () =>
                DOMRect.fromRect({ x: 40, y: window.innerHeight - 40, width: 60, height: 24 });
          }}
          onClick={() => setOpen(true)}
        >
          Filter
        </button>
        {open ? (
          <Popover
            anchor={anchor}
            label="Filter records"
            held={false}
            onClose={() => setOpen(false)}
          >
            <p>Conditions</p>
          </Popover>
        ) : null}
      </>
    );
  }
  try {
    render(<Filter />);
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    const panel = screen.getByRole("dialog", { name: "Filter records" });
    expect(panel.style.top).toBe("");
    expect(parseFloat(panel.style.bottom)).toBeGreaterThan(40);
    expect(parseFloat(panel.style.maxHeight)).toBeGreaterThanOrEqual(180);
  } finally {
    height.mockRestore();
  }
});
