// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_KIND_RECORDS } from "@dohc/workspace-contracts/kinds";
import { SHORTCUTS } from "../../shortcuts/shortcutRegistry";
import { fileName } from "./EditorTabs";
import { EmptyEditorGroup } from "./EmptyEditorGroup";

afterEach(cleanup);

const DOCUMENT = "Page";
const LABELS = {
  app: "App",
  markdown: DOCUMENT,
  collection: "Collection",
  drawing: FILE_KIND_RECORDS.drawing.name,
};

const FILES = [
  { path: "a.md", kind: "file" as const },
  { path: "Lisbon trip/Trip plan.md", kind: "file" as const },
  { path: "sketch.excalidraw", kind: "file" as const },
];

function renderStart(overrides: Partial<Parameters<typeof EmptyEditorGroup>[0]> = {}) {
  const props = {
    platform: "win32",
    create: { app: vi.fn(), markdown: vi.fn(), collection: vi.fn(), drawing: vi.fn() },
    recent: [],
    files: FILES,
    onOpen: vi.fn(),
    ...overrides,
  };
  render(<EmptyEditorGroup {...props} />);
  return props;
}

describe("start surface tiles", () => {
  it.each(["app", "markdown", "collection", "drawing"] as const)(
    "runs the %s action from its tile",
    async (kind) => {
      const { create } = renderStart();
      fireEvent.click(screen.getByRole("button", { name: LABELS[kind] }));
      expect(create[kind]).toHaveBeenCalledOnce();
      for (const other of Object.keys(create) as (keyof typeof create)[]) {
        if (other !== kind) expect(create[other]).not.toHaveBeenCalled();
      }
    },
  );

  it("shows only the kinds the workspace can make, a page first", () => {
    renderStart({ create: { drawing: vi.fn(), markdown: vi.fn() } });
    expect(screen.getAllByRole("button").map((tile) => tile.textContent)).toEqual([
      `${DOCUMENT}Ctrl+N`,
      LABELS.drawing,
    ]);
  });

  it.each([
    ["win32", "Ctrl+N", "Control+N"],
    ["darwin", "⌘N", "Meta+N"],
  ])(
    "labels the document tile with the registry's new-file chord on %s",
    (platform, text, aria) => {
      renderStart({ platform });
      const tile = screen.getByRole("button", { name: DOCUMENT });
      expect(tile.textContent).toBe(`${DOCUMENT}${text}`);
      expect(tile.getAttribute("aria-keyshortcuts")).toBe(aria);
    },
  );

  it("follows a changed new-file binding", () => {
    const accelerators = SHORTCUTS["new-file"].accelerators;
    const original = accelerators[0];
    Reflect.set(accelerators, "0", "CommandOrControl+Shift+M");
    try {
      renderStart();
      const tile = screen.getByRole("button", { name: DOCUMENT });
      expect(tile.textContent).toBe(`${DOCUMENT}Ctrl+Shift+M`);
      expect(tile.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+M");
    } finally {
      Reflect.set(accelerators, "0", original);
    }
  });

  it("reaches each tile with Tab and runs it with Enter or Space", async () => {
    const user = userEvent.setup();
    const { create } = renderStart();

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: DOCUMENT }));
    await user.keyboard("{Enter}");
    expect(create.markdown).toHaveBeenCalledOnce();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: LABELS.app }));

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collection" }));
    await user.keyboard(" ");
    expect(create.collection).toHaveBeenCalledOnce();

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: LABELS.drawing }));
  });

  it("ignores presses while an action is still running", async () => {
    let finish = () => {};
    const drawing = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const markdown = vi.fn();
    renderStart({ create: { drawing, markdown } });

    fireEvent.click(screen.getByRole("button", { name: LABELS.drawing }));
    fireEvent.click(screen.getByRole("button", { name: LABELS.drawing }));
    fireEvent.click(screen.getByRole("button", { name: DOCUMENT }));
    expect(drawing).toHaveBeenCalledOnce();
    expect(markdown).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => {
      fireEvent.click(screen.getByRole("button", { name: LABELS.drawing }));
      expect(drawing).toHaveBeenCalledTimes(2);
    });
  });
});

describe("start surface recent", () => {
  it("lists listed recent files, most recent first, by their tab names, and opens one", () => {
    const { onOpen } = renderStart({
      recent: ["sketch.excalidraw", "gone.md", "tab://collection/c1", "Lisbon trip/Trip plan.md"],
    });
    const recent = within(screen.getByRole("region", { name: "Recent" }));
    const rows = recent.getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([
      fileName("sketch.excalidraw"),
      `${fileName("Lisbon trip/Trip plan.md")}Lisbon trip`,
    ]);
    expect(rows[1]!.title).toBe("Lisbon trip/Trip plan.md");

    fireEvent.click(rows[1]!);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("Lisbon trip/Trip plan.md");
  });

  it("shows at most five", () => {
    const files = Array.from({ length: 8 }, (_, index) => ({ path: `f${index}.md` }));
    renderStart({ files, recent: files.map((file) => file.path) });
    expect(
      within(screen.getByRole("region", { name: "Recent" })).getAllByRole("button"),
    ).toHaveLength(5);
  });

  it.each([
    ["no recent path", { recent: [] }],
    ["no listing yet", { recent: ["a.md"], files: null }],
  ])("is absent with %s", (_name, overrides) => {
    renderStart(overrides);
    expect(screen.queryByRole("region", { name: "Recent" })).toBeNull();
  });
});

describe("start surface drop zone", () => {
  const dropped = new File(["# Notes"], "notes.md");

  it("takes files dropped anywhere on the surface into an empty workspace", () => {
    const onDropFiles = vi.fn();
    renderStart({ files: [], onDropFiles });
    expect(screen.getByTestId("start-drop").textContent).toBe("Drop files here to add them");
    const zone = screen.getByTestId("start-surface");

    const over = createEvent.dragOver(zone, {
      dataTransfer: { types: ["Files"], dropEffect: "none" },
    });
    fireEvent(zone, over);
    expect(over.defaultPrevented).toBe(true);
    expect(screen.getByTestId("start-drop").textContent).toBe("Drop to add files");

    fireEvent.drop(zone, { dataTransfer: { files: [dropped], types: ["Files"] } });
    expect(onDropFiles).toHaveBeenCalledExactlyOnceWith([dropped]);
  });

  it("leaves a drag without files alone", () => {
    renderStart({ files: [], onDropFiles: vi.fn() });
    const zone = screen.getByTestId("start-surface");
    const over = createEvent.dragOver(zone, { dataTransfer: { types: ["text/plain"] } });
    fireEvent(zone, over);
    expect(over.defaultPrevented).toBe(false);
  });

  it.each([
    ["the workspace has files", { onDropFiles: vi.fn() }],
    ["the listing has not landed", { files: null, onDropFiles: vi.fn() }],
    ["the workspace takes no import", { files: [] }],
  ])("is absent when %s", (_name, overrides) => {
    renderStart(overrides);
    expect(screen.queryByTestId("start-drop")).toBeNull();
  });
});

describe("start surface agent action", () => {
  it("opens agent settings from an empty workspace", () => {
    const onConnectAgent = vi.fn();
    renderStart({ create: {}, files: [], onConnectAgent });
    fireEvent.click(screen.getByRole("button", { name: "Connect an agent" }));
    expect(onConnectAgent).toHaveBeenCalledOnce();
  });

  it("leaves a workspace with files to its work", () => {
    renderStart({ onConnectAgent: vi.fn() });
    expect(screen.queryByRole("button", { name: "Connect an agent" })).toBeNull();
  });
});

it("says only to select a file where nothing can be made and nothing is recent", () => {
  renderStart({ create: {}, files: [] });
  expect(screen.getByTestId("start-surface").textContent).toBe("Select a file");
  expect(screen.queryByRole("button")).toBeNull();
});

describe("workspace home", () => {
  const attention = { proposalCount: 0, conflictCount: 0, heldCount: 0 };

  it("names the workspace and offers Share only to its owner", () => {
    const onShare = vi.fn();
    renderStart({ workspaceName: "Lisbon trip", onShare });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Lisbon trip");
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(onShare).toHaveBeenCalledOnce();
    cleanup();

    renderStart({
      workspaceName: "Lisbon trip",
      onShare,
      shareBanner: { granter: "Ana", accessLabel: "Can edit" },
    });
    expect(screen.getByTestId("start-share-banner").textContent).toBe("Shared by Ana · Can edit");
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  });

  it.each([
    [{ ended: true }, "Shared by Ana · Ended"],
    [{ damaged: true, ended: true }, "Shared by Ana · Damaged"],
  ])("says when a received share is %o", (state, text) => {
    renderStart({
      workspaceName: "Trip",
      shareBanner: { granter: "Ana", accessLabel: "Can edit", ...state },
    });
    expect(screen.getByTestId("start-share-banner").textContent).toBe(text);
  });

  it("lists only what needs attention, each with its review action", () => {
    const onReviewProposal = vi.fn();
    const onReviewConflicts = vi.fn();
    renderStart({
      needsAttention: {
        ...attention,
        proposalCount: 1,
        onReviewProposal,
        conflictCount: 3,
        onReviewConflicts,
      },
    });
    const band = within(screen.getByRole("region", { name: "Needs attention" }));
    expect(band.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "1 change proposalReview",
      "3 sync conflictsReview conflicts",
    ]);
    fireEvent.click(band.getByRole("button", { name: "Review" }));
    fireEvent.click(band.getByRole("button", { name: "Review conflicts" }));
    expect(onReviewProposal).toHaveBeenCalledOnce();
    expect(onReviewConflicts).toHaveBeenCalledOnce();
  });

  it("hides Needs attention when nothing does", () => {
    renderStart({ needsAttention: attention });
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("opens apps and Collections by click and middle click", () => {
    const onOpen = vi.fn();
    renderStart({
      onOpen,
      apps: [{ name: "Trip planner", tabPath: "tab://app/apps%2Ftrip" }],
      collections: [{ name: "Budget", tabPath: "tab://collection/Budget" }],
    });
    const band = within(screen.getByRole("region", { name: "Apps and Collections" }));
    const [app, collection] = band.getAllByRole("button");
    expect(collection!.textContent).toBe("Budget");
    fireEvent.click(app!);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 });
    fireEvent(collection!, down);
    expect(down.defaultPrevented).toBe(true);
    fireEvent(collection!, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    fireEvent(collection!, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(onOpen.mock.calls).toEqual([["tab://app/apps%2Ftrip"], ["tab://collection/Budget"]]);
  });

  it("shows custom emoji icon and summary on Home App cards, falling back to an initial tile", () => {
    renderStart({
      apps: [
        {
          root: "trip-planner",
          name: "Trip planner",
          icon: "✈️",
          summary: "Day-by-day stops and bookings",
          tabPath: "tab://app/trip-planner",
        },
        {
          root: "budget",
          name: "Budget",
          tabPath: "tab://app/budget",
        },
      ],
    });
    const band = within(screen.getByRole("region", { name: "Apps and Collections" }));
    const [trip, budget] = band.getAllByRole("button");
    expect(trip!.textContent).toContain("✈️");
    expect(trip!.textContent).toContain("Trip planner");
    expect(trip!.textContent).toContain("Day-by-day stops and bookings");
    expect(trip!.title).toBe("Trip planner\nDay-by-day stops and bookings");
    expect(budget!.textContent).toContain("B");
    expect(budget!.textContent).toContain("Budget");
    expect(budget!.title).toBe("");
  });

  it("opens a recent file by middle click", () => {
    const { onOpen } = renderStart({ recent: ["a.md"] });
    const row = within(screen.getByRole("region", { name: "Recent" })).getByRole("button");
    const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    fireEvent(row, middle);
    expect(middle.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("a.md");
  });

  it("is absent without its data", () => {
    renderStart();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByRole("region", { name: "Apps and Collections" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Since you last looked" })).toBeNull();
  });

  it("renders Since you last looked with click, middle click, Mark all seen, and overflow link", () => {
    const onOpenItem = vi.fn();
    const onMarkAllSeen = vi.fn();
    const onOpenHistory = vi.fn();
    const item = {
      key: "file:notes/plan.md",
      kind: "file" as const,
      title: "plan",
      subtitle: "notes",
      authorLabel: "Claude",
      recordedAtMs: Date.now() - 60_000,
      openTarget: { kind: "tab" as const, tabPath: "notes/plan.md" },
      changeCount: 1,
    };
    renderStart({
      create: {},
      files: [],
      changesSinceLastSeen: {
        items: [item],
        moreCount: 3,
        onOpenItem,
        onMarkAllSeen,
        onOpenHistory,
      },
    });
    const band = within(screen.getByRole("region", { name: "Since you last looked" }));
    const row = band.getByRole("button", { name: /plan/i });
    expect(row.textContent).toContain("notes");
    expect(row.textContent).toContain("Claude");
    fireEvent.click(row);
    fireEvent(row, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(onOpenItem).toHaveBeenCalledTimes(2);
    expect(onOpenItem).toHaveBeenLastCalledWith(item);

    fireEvent.click(band.getByTestId("home-mark-all-seen"));
    expect(onMarkAllSeen).toHaveBeenCalledOnce();

    fireEvent.click(band.getByTestId("home-changes-more"));
    expect(onOpenHistory).toHaveBeenCalledOnce();
  });
});
