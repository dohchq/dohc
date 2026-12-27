// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idleEngineDoc } from "./FileInspector.engine-fixture";
import { scrollToPlace } from "./editor/scrollToPlace";
import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { resetAutomationButtonsForTests } from "./collections/useAutomationButtons";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "../workspaces/workspaceTextLimits";

// Collect the real lazy modules before hook and renderer assertion timers start.
import "./markdown/IncrementalMarkdownDocument";
import "./editor/MarkdownEditor";
import "./SourceCodeEditor";

const engineDocState = idleEngineDoc();

vi.mock("./editor/scrollToPlace", () => ({ scrollToPlace: vi.fn() }));

vi.mock("./collab/useEngineDoc", () => ({
  useEngineDoc: () => engineDocState,
}));

describe("links in a note shown in read mode", () => {
  const bridgeMock = {
    onWorkspaceActivity: vi.fn(() => () => undefined),
    // A document over the WYSIWYG threshold opens in read mode, where a click
    // on a link follows it.
    readWorkspaceText: vi.fn(async () => ({
      text: `See [Missing Page](Missing%20Page.md) here.\n\n${"x".repeat(WYSIWYG_MARKDOWN_THRESHOLD_BYTES)}\n`,
      truncated: false,
    })),
    writeWorkspaceText: vi.fn(async () => ({ path: "a.md", recorded: true })),
    createWorkspaceFile: vi.fn(async ({ relativePath }: { relativePath: string }) => ({
      path: relativePath,
    })),
    linksResolve: vi.fn(async () => ({
      results: [] as Array<{ path: string | null; create: string; fragment: string | null }>,
    })),
    openFileExternally: vi.fn(async () => undefined),
    linksIn: vi.fn(async () => null),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
  };

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });

  afterEach(() => {
    cleanup();
    resetAutomationButtonsForTests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetOrphanedDrafts();
  });

  it.each([
    ["> # Note", 0],
    ["# `<div>`", 0],
    [
      "# Plan\n\n[ref]: https://example.com\n\n" +
        ("x".repeat(4300) + "\n\n").repeat(8) +
        "> # Note",
      1,
    ],
  ] as const)(
    "follows a heading after skipped headings, occurrence %#",
    async (before, occurrence) => {
      bridgeMock.readWorkspaceText.mockResolvedValueOnce({
        text: ["---", "title: Example", "---", before, "", "Plan", "===="].join("\n"),
        truncated: false,
      });
      render(
        <FileInspector
          workspaceId="ws-1"
          path="a.md"
          allows={pathAllows({ shareView: true }, "a.md")}
          headingTarget={{ anchor: "plan", occurrence, nonce: 1 }}
        />,
      );
      await waitFor(() => expect(scrollToPlace).toHaveBeenCalledOnce());
      const headings = screen.getAllByRole("heading", { name: "Plan" });
      expect(scrollToPlace).toHaveBeenCalledWith(headings[occurrence], true);
    },
  );

  it("shows a record's buttons without a history dialog and hides them in read-only shares", async () => {
    const listRecordButtons = vi.fn(async () => ({
      record: {
        id: "rec-12",
        path: "a.md",
        conflicted: false,
        values: [
          {
            field: "title",
            value: "Invoice 12",
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      },
      collectionPath: "Invoices",
      fields: ["Mark paid"],
    }));
    vi.stubGlobal("dohcDesktop", {
      ...bridgeMock,
      listRecordButtons,
      listAutomationButtons: async () => ({
        buttons: [
          {
            field: "Mark paid",
            table: null,
            state: { kind: "ready", automationId: "collection:Invoices#paid" },
          },
        ],
      }),
      onAutomationRunSettled: () => () => undefined,
      onAutomationRunWaiting: () => () => undefined,
      onCollectionAutomationsChanged: () => () => undefined,
    });
    const props = {
      workspaceId: "ws-1",
      path: "a.md",
      onButtonError: vi.fn(),
      onButtonNotice: vi.fn(),
    };
    const view = render(<FileInspector {...props} />);
    const name = "Mark paid for Invoice 12";
    expect(await screen.findByRole("button", { name })).toBeTruthy();
    expect(screen.queryByTestId("record-history-open")).toBeNull();
    view.rerender(<FileInspector {...props} allows={pathAllows({ shareView: true }, "a.md")} />);
    await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
  });

  it("creates an unresolved link target before opening it, and avoids creation in read-only shares", async () => {
    bridgeMock.linksResolve.mockResolvedValue({
      results: [{ path: null, create: "Missing Page.md", fragment: null }],
    });
    const onOpenPath = vi.fn();
    const first = render(<FileInspector workspaceId="ws-1" path="a.md" onOpenPath={onOpenPath} />);
    const link = await screen.findByRole("link", { name: "Missing Page" });
    fireEvent.click(link);
    await waitFor(() => expect(onOpenPath).toHaveBeenCalledWith("Missing Page.md", undefined));
    expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "Missing Page.md",
      initialText: "",
      exclusive: true,
    });
    first.unmount();

    bridgeMock.createWorkspaceFile.mockClear();
    onOpenPath.mockClear();
    const onButtonNotice = vi.fn();
    render(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        allows={pathAllows({ shareView: true }, "a.md")}
        onOpenPath={onOpenPath}
        onButtonNotice={onButtonNotice}
      />,
    );
    const roLink = await screen.findByRole("link", { name: "Missing Page" });
    fireEvent.click(roLink);
    await waitFor(() =>
      expect(onButtonNotice).toHaveBeenCalledWith("This linked page does not exist yet."),
    );
    expect(bridgeMock.createWorkspaceFile).not.toHaveBeenCalled();
    expect(onOpenPath).not.toHaveBeenCalled();
  });
});
