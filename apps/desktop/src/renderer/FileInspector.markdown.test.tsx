// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { deferred } from "../testing/deferred";
import type { UseEngineDoc } from "./collab/useEngineDoc";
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

  it("opens a note over the limit in bytes as the read preview, even under it in characters", async () => {
    // A live session seeds at most WYSIWYG_MARKDOWN_THRESHOLD_BYTES of UTF-8,
    // so the WYSIWYG editor must not open a note past it without one.
    // Each sentence is 10 characters and 30 bytes.
    const japanese = `# 長いメモ\n\n${"長いメモの段落です。".repeat(Math.floor(WYSIWYG_MARKDOWN_THRESHOLD_BYTES / 20))}\n`;
    expect(japanese.length).toBeLessThan(WYSIWYG_MARKDOWN_THRESHOLD_BYTES);
    expect(new TextEncoder().encode(japanese).byteLength).toBeGreaterThan(
      WYSIWYG_MARKDOWN_THRESHOLD_BYTES,
    );
    const read = bridgeMock.readWorkspaceText.getMockImplementation();
    bridgeMock.readWorkspaceText.mockImplementation(async () => ({
      text: japanese,
      truncated: false,
    }));
    try {
      render(<FileInspector workspaceId="ws-1" path="a.md" />);
      expect((await screen.findByTestId("markdown-edit-toggle")).textContent).toContain("Edit");
    } finally {
      if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
    }
  });

  it("shows truncated markdown in the bounded read-only source viewer", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValueOnce({
      text: "# Large document\n\nThis is the bounded prefix.\n",
      truncated: true,
    });
    const view = render(<FileInspector workspaceId="ws-1" path="large.md" />);

    const source = await screen.findByTestId("markdown-source-view");
    const content = await waitFor(() => {
      const found = source.querySelector(".cm-content");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });

    expect(content.getAttribute("contenteditable")).toBe("false");
    expect(content.textContent).toContain("# Large document");
    expect(screen.getByTestId("view-markdown")).toBeTruthy();
    expect(view.container.querySelector(".dohc-readable-text")).toBeNull();
    expect(screen.getByTestId("truncated-notice")).toBeTruthy();
    // About lists the links into a document, so the document asks for none.
    expect(bridgeMock.linksIn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Open full file externally" }));
    await waitFor(() =>
      expect(bridgeMock.openFileExternally).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        relativePath: "large.md",
      }),
    );
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  // The page's own line says why it is read-only, in the browser's words, and
  // offers Try again where dohc is not trying by itself.
  it.each([
    [
      "host-refused",
      {
        state: "host-refused",
        message:
          "dohc could not open this page for editing. The server is editing too many pages right now.",
        reason: "The server is editing too many pages right now.",
      },
      "The server is editing too many pages right now. You can still read it.",
    ],
    [
      "failed",
      {
        state: "failed",
        message: "dohc could not open this file for editing.",
        reason: "The server did not start live editing for this page.",
      },
      "The server did not start live editing for this page. You can still read it.",
    ],
    [
      "host-refused without a reason",
      { state: "host-refused", message: "dohc could not open this page for editing." },
      "dohc could not open this page for editing. You can still read it.",
    ],
    [
      "pending",
      { state: "pending", message: "Record saved on this device. Waiting to send." },
      "Record saved on this device. Waiting to send.",
    ],
  ] as const)(
    "states why a %s shared page is read-only on the page",
    async (_name, waiting, line) => {
      const read = bridgeMock.readWorkspaceText.getMockImplementation();
      bridgeMock.readWorkspaceText.mockImplementation(async () => ({
        text: "# Plan",
        truncated: false,
      }));
      Object.assign(engineDocState, {
        engineMayEdit: false,
        readOnlyReason: "shared-waiting",
        liveHostUnavailable: true,
        sharedWaiting: waiting,
      });
      try {
        render(<FileInspector workspaceId="ws-1" path="a.md" />);
        const notice = await screen.findByTestId("engine-may-hold-document-notice");
        expect(notice.textContent).toBe(`${line}Try again`);
        // Only a page dohc is still opening by itself wears the ring.
        expect(within(notice).queryByTestId("engine-may-hold-document-ring")).toBeNull();
      } finally {
        Object.assign(engineDocState, {
          engineMayEdit: true,
          readOnlyReason: null,
          liveHostUnavailable: false,
          sharedWaiting: null,
        });
        if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
      }
    },
  );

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

  it("rereads disk content without flashing stale pre-live text when a live note becomes read-only", async () => {
    const read = bridgeMock.readWorkspaceText.getMockImplementation();
    const liveDoc = markdownToYDoc("# Note\n\nWALKA1O1 WALKA3O1 WALKC2T1\n");
    const reread = deferred<{ text: string; truncated: boolean; contentHash: string }>();
    let reads = 0;
    bridgeMock.readWorkspaceText.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) {
        return { text: "# Note\n\nWALKA1O1\n", truncated: false, contentHash: "hash-1" };
      }
      return reread.promise;
    });
    const prevAvailable = engineDocState.available;
    const prevDoc = engineDocState.doc;
    try {
      engineDocState.available = true;
      engineDocState.doc = liveDoc;
      const view = render(
        <FileInspector
          workspaceId="ws-1"
          path="a.md"
          allows={pathAllows({ shareView: true, shareViewWritable: true }, "a.md")}
        />,
      );
      await waitFor(() => expect(reads).toBe(1));

      engineDocState.available = false;
      engineDocState.doc = null;
      view.rerender(
        <FileInspector
          workspaceId="ws-1"
          path="a.md"
          allows={pathAllows({ shareView: true }, "a.md")}
        />,
      );

      expect(screen.queryByText("WALKA1O1")).toBeNull();
      expect(screen.queryByTestId("markdown-editor")).toBeNull();
      await waitFor(() => expect(reads).toBe(2));
      expect(screen.queryByText("WALKA1O1")).toBeNull();

      reread.resolve({
        text: "# Note\n\nWALKA1O1 WALKA3O1 WALKC2T1\n",
        truncated: false,
        contentHash: "hash-2",
      });
      await screen.findByText("WALKA1O1 WALKA3O1 WALKC2T1");
    } finally {
      engineDocState.available = prevAvailable;
      engineDocState.doc = prevDoc;
      liveDoc.destroy();
      if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
    }
  });
});
