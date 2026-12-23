// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { WidgetFrame } from "./canvas/WidgetSettings";
import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "../workspaces/workspaceTextLimits";

// Collect the real lazy modules before hook and renderer assertion timers start.
import "./markdown/IncrementalMarkdownDocument";
import "./editor/MarkdownEditor";
import "./SourceCodeEditor";

// The file reader renders through the shared markdown component map, so a
// document reads the same wherever dohc shows it. The map itself is pinned
// beside it (markdownComponents.test.tsx); this pins that the reader still
// hands it over — nothing else renders a table through FileInspector, so the
// reader could quietly fall back to react-markdown's bare defaults and every
// other test would stay green.
//
// Mocks the full UseEngineDoc contract, not just the fields this file reads —
// a partial mock hands undefined to a `!== null` check elsewhere in
// FileInspector.tsx (removalInProgress), which is not the same as null.
const engineDocState: UseEngineDoc = {
  available: false,
  lastSave: null,
  pairedInstalls: 0,
  opening: false,
  engineMayEdit: true,
  readOnlyReason: null,
  doc: null,
  objectId: null,
  versionId: null,
  saveState: { kind: "saved-here" },
  saveError: null,
  authorCapacity: false,
  documentUnavailable: false,
  liveHostUnavailable: false,
  engineMayHoldDocument: false,
  keptEditsPath: null,
  deletedWhileEditing: false,
  goneCause: null,
  deletedDraftId: null,
  recoveryAssets: null,
  permanentFailureWhileEditing: false,
  permanentFailureDraftId: null,
  changedOutside: null,
  unsavedEditsPending: () => false,
  readOnlyWhileEditing: false,
  readOnlyDraftId: null,
  readOnlyCause: null,
  retryReplacement: null,
  replacedDraftIds: [],
  removalInProgress: null,
  artifactAssets: [],
  addImage: async () => ({ status: "unavailable" }),
  readArtifactAsset: async () => {
    throw new Error("no artifact asset");
  },
  flushPendingLocalUpdates: async () => undefined,
};

vi.mock("./collab/useEngineDoc", () => ({
  useEngineDoc: () => engineDocState,
}));

const TABLE_DOCUMENT = [
  "# Limits",
  "",
  "| Field | Limit |",
  "| --- | ---: |",
  "| name | 214 |",
  "| entry | 1024 |",
  "",
  // Cross the WYSIWYG threshold without using a truncated read. This
  // test owns the non-truncated rich-read branch; the test below owns the
  // bounded source branch for truncated Markdown.
  "x".repeat(WYSIWYG_MARKDOWN_THRESHOLD_BYTES),
  "",
].join("\n");

describe("FileInspector renders markdown through the shared component map", () => {
  const bridgeMock = {
    // A document over the WYSIWYG threshold opens in read mode, which is where
    // the rendered document — rather than the editor — is what this test reads.
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn(async () => ({
      text: TABLE_DOCUMENT,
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
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetOrphanedDrafts();
  });

  it("shows a joined page's level where its Edit toggle would be", async () => {
    render(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        levelMark={{ label: "View only", title: "Grace lets members view only" }}
      />,
    );
    const mark = await screen.findByTestId("level-mark");
    expect(mark.textContent).toBe("View only");
    expect(mark.getAttribute("title")).toBe("Grace lets members view only");
    expect(screen.queryByTestId("markdown-edit-toggle")).toBeNull();
  });

  it("says in a widget that a page is shared to read", async () => {
    render(
      <WidgetFrame title="Plan" actions={[]}>
        <FileInspector
          workspaceId="ws-1"
          path="a.md"
          allows={pathAllows({ shareView: true }, "a.md")}
        />
      </WidgetFrame>,
    );
    const mark = await screen.findByText("Read-only");
    expect(mark.closest("[data-state]")!.getAttribute("title")).toBe(
      "This page is shared with you to read.",
    );
    expect(screen.queryByTestId("markdown-edit-toggle")).toBeNull();
  });

  it("creates an unresolved link target before opening it, and avoids creation in read-only shares", async () => {
    const read = bridgeMock.readWorkspaceText.getMockImplementation();
    bridgeMock.readWorkspaceText.mockImplementation(async () => ({
      text: `See [Missing Page](Missing%20Page.md) here.\n\n${"x".repeat(WYSIWYG_MARKDOWN_THRESHOLD_BYTES)}\n`,
      truncated: false,
    }));
    bridgeMock.linksResolve.mockResolvedValue({
      results: [{ path: null, create: "Missing Page.md", fragment: null }],
    });
    try {
      const onOpenPath = vi.fn();
      const first = render(
        <FileInspector workspaceId="ws-1" path="a.md" onOpenPath={onOpenPath} />,
      );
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
    } finally {
      if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
    }
  });
});
