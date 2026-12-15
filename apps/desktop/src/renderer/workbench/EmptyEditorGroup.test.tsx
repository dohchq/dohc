// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_KIND_RECORDS } from "@dohc/workspace-contracts/kinds";
import { EmptyEditorGroup } from "./EmptyEditorGroup";

afterEach(cleanup);

const DOCUMENT = "New page";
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

  it("only offers the available actions and keeps recent work before the app list", () => {
    const { onOpen } = renderStart({
      create: { collection: vi.fn() },
      apps: [{ name: "Trip planner", tabPath: "tab://app/trip" }],
      recent: ["Lisbon trip/Trip plan.md"],
    });
    const buttons = within(screen.getByTestId("start-surface")).getAllByRole("button");
    expect(buttons).toEqual([
      screen.getByRole("button", { name: "Collection" }),
      screen.getByRole("button", { name: /Lisbon trip/ }),
      screen.getByRole("button", { name: /Trip planner/ }),
    ]);
    fireEvent.click(buttons[1]);
    expect(onOpen).toHaveBeenCalledWith("Lisbon trip/Trip plan.md");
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
});

describe("workspace home", () => {
  it("offers a form on the empty canvas and an existing app with its own records after that", () => {
    const onForm = vi.fn();
    const onPair = vi.fn();
    renderStart({ files: [], onForm });
    fireEvent.click(screen.getByRole("button", { name: "Form and responses" }));
    expect(onForm).toHaveBeenCalledOnce();
    cleanup();
    const records = { name: "Feedback", tabPath: "feedback-table" };
    const app = { name: "Report", tabPath: "report", collections: [records] };
    renderStart({ apps: [app], onForm, onPair });
    expect(screen.queryByRole("button", { name: "Form and responses" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Report with Feedback" }));
    expect(onPair).toHaveBeenCalledWith("report", "feedback-table");
  });

  const attention = { proposalCount: 0, conflictCount: 0, heldCount: 0 };

  it("finds existing files from Home before and after the first file is opened", () => {
    const onQuickOpen = vi.fn();
    for (const recent of [[], ["a.md"]]) {
      renderStart({ recent, onQuickOpen, create: {} });
      fireEvent.click(screen.getByRole("button", { name: "Find a file" }));
      cleanup();
    }
    expect(onQuickOpen).toHaveBeenCalledTimes(2);
    for (const files of [null, []]) {
      renderStart({ files, onQuickOpen });
      expect(screen.queryByRole("button", { name: "Find a file" })).toBeNull();
      cleanup();
    }
  });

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

  it("keeps an app with its own list even when another list has the same name", () => {
    const roster = { name: "Volunteers", tabPath: "tab://list/crew" };
    const app = {
      name: "Garden signup",
      tabPath: "tab://app/signup",
      collections: [roster],
    };
    const { onOpen } = renderStart({
      apps: [app],
      collections: [{ name: "Volunteers", tabPath: "tab://list/other" }],
    });
    const together = within(screen.getByRole("group", { name: app.name }));
    fireEvent.click(together.getByRole("button", { name: roster.name }));
    expect(onOpen).toHaveBeenLastCalledWith(roster.tabPath);
    fireEvent.click(together.getByRole("button", { name: app.name }));
    expect(onOpen).toHaveBeenLastCalledWith(app.tabPath);
    expect(screen.getAllByRole("button", { name: roster.name })).toHaveLength(2);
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
});
