// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { deferred } from "../testing/deferred";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { FileInspector } from "./FileInspector";
import { captureOrphanedDraft, resetOrphanedDrafts } from "./orphanedDrafts";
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
  doc: null,
  objectId: null,
  versionId: null,
  saveState: { kind: "saved-here" },
  saveError: null,
  authorCapacity: false,
  notInVersion: false,
  documentUnavailable: false,
  liveHostUnavailable: false,
  engineMayHoldDocument: false,
  artifactAssetsInvalid: false,
  keptEditsPath: null,
  deletedWhileEditing: false,
  goneCause: null,
  deletedDraftId: null,
  recoveryAssets: null,
  permanentFailureWhileEditing: false,
  permanentFailureDraftId: null,
  changedOutside: null,
  outsideWriteWaiting: false,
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

  it.each(["truncated with engine available", "access ended on a writable share"] as const)(
    "gives enabled Edit no reason title: %s",
    async (cause) => {
      const previous = {
        available: engineDocState.available,
        readOnlyCause: engineDocState.readOnlyCause,
      };
      engineDocState.available = cause === "truncated with engine available";
      engineDocState.readOnlyCause =
        cause === "access ended on a writable share" ? "access-ended" : null;
      bridgeMock.readWorkspaceText.mockResolvedValueOnce({
        text: TABLE_DOCUMENT,
        truncated: cause === "truncated with engine available",
      });
      try {
        render(<FileInspector workspaceId="ws-1" path="a.md" />);
        const toggle = await screen.findByTestId("markdown-edit-toggle");
        await waitFor(() => {
          expect(toggle.hasAttribute("disabled")).toBe(false);
          expect(toggle.getAttribute("aria-disabled")).not.toBe("true");
        });
        expect(toggle.getAttribute("title")).toBeNull();
      } finally {
        Object.assign(engineDocState, previous);
      }
    },
  );

  it("shows a table as a table, inside the wrapper that keeps the page from scrolling sideways", async () => {
    const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await screen.findByTestId("view-markdown");

    const pane = await waitFor(() => {
      const found = view.container.querySelector(".dohc-readable-text table");
      expect(found).not.toBeNull();
      return found as HTMLTableElement;
    });

    expect(Array.from(pane.querySelectorAll("th")).map((cell) => cell.textContent)).toEqual([
      "Field",
      "Limit",
    ]);
    expect(Array.from(pane.querySelectorAll("td")).map((cell) => cell.textContent)).toEqual([
      "name",
      "214",
      "entry",
      "1024",
    ]);
    expect(view.container.querySelector(".dohc-readable-text")?.textContent).not.toContain("|");
    // The shared map's own table wrapper, the editor's: a wide table scrolls
    // inside itself so the page never scrolls sideways. react-markdown's bare
    // table has no wrapper at all, which is what makes this the probe for the
    // map.
    expect(pane.parentElement?.className).toBe("tableWrapper");
  });

  it("leaves a truncated file's reason to its notice: no strip sentence and no chip tooltip", async () => {
    // A set-aside edit puts the chip up, which a clean truncated file has not.
    captureOrphanedDraft("ws-1", "large.md", "Earlier text");
    bridgeMock.readWorkspaceText.mockResolvedValueOnce({
      text: "# Large document\n\nThis is the bounded prefix.\n",
      truncated: true,
    });
    render(<FileInspector workspaceId="ws-1" path="large.md" />);

    await screen.findByTestId("markdown-source-view");
    expect(screen.getByTestId("truncated-notice")).toBeTruthy();
    expect(screen.queryByTestId("view-markdown-source")).toBeNull();
    const chip = await screen.findByTestId("markdown-save-state");
    expect(chip.dataset.state).toBe("recovery");
    expect(chip.getAttribute("title")).toBe("");
    // Edit names the size limit, not the set-aside edit, which doesn't stop editing.
    expect(screen.getByRole("button", { name: "Edit" }).getAttribute("title")).toBe(
      "This file is too large to edit in dohc.",
    );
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

  it.each([
    { surface: "the editor", text: "---\ntitle: Plan\nstatus: draft\n---\n\nBase paragraph.\n" },
    {
      surface: "the read preview",
      text: `---\ntitle: Plan\nstatus: draft\n---\n\n${TABLE_DOCUMENT}`,
    },
  ])(
    "draws a record's body without the title and the properties in $surface, and a file tab with both",
    async ({ text }) => {
      const read = bridgeMock.readWorkspaceText.getMockImplementation();
      bridgeMock.readWorkspaceText.mockImplementation(async () => ({ text, truncated: false }));
      try {
        const view = render(<FileInspector workspaceId="ws-1" path="a.md" recordBody />);
        const document = await screen.findByTestId("view-markdown");
        await waitFor(() =>
          expect(document.textContent).toContain(
            text.includes("Base paragraph.") ? "Base paragraph." : "Limits",
          ),
        );
        expect(screen.queryByTestId("page-identity")).toBeNull();
        expect(screen.queryByTestId("properties-panel")).toBeNull();
        expect(screen.getByTestId("markdown-edit-toggle")).toBeTruthy();

        view.rerender(<FileInspector workspaceId="ws-1" path="a.md" />);
        expect(((await screen.findByTestId("page-title")) as HTMLTextAreaElement).value).toBe(
          "Plan",
        );
        expect(await screen.findByTestId("properties-panel")).toBeTruthy();
      } finally {
        bridgeMock.readWorkspaceText.mockImplementation(read!);
      }
    },
  );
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
      Object.assign(engineDocState, { liveHostUnavailable: true, sharedWaiting: waiting });
      try {
        render(<FileInspector workspaceId="ws-1" path="a.md" />);
        const notice = await screen.findByTestId("engine-may-hold-document-notice");
        expect(notice.textContent).toBe(`${line}Try again`);
        // Only a page dohc is still opening by itself wears the ring.
        expect(within(notice).queryByTestId("engine-may-hold-document-ring")).toBeNull();
      } finally {
        Object.assign(engineDocState, { liveHostUnavailable: false, sharedWaiting: null });
        if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
      }
    },
  );

  // A page waiting for its owner's dohc opens live by itself, so the page
  // shows a ring beside its cause at once, with no Try again, and the toast waits.
  it("shows a ring beside the state of a page waiting for its owner's dohc", async () => {
    const read = bridgeMock.readWorkspaceText.getMockImplementation();
    bridgeMock.readWorkspaceText.mockImplementation(async () => ({
      text: "# Plan",
      truncated: false,
    }));
    Object.assign(engineDocState, {
      liveHostUnavailable: true,
      sharedWaiting: {
        state: "host-refused",
        awaitsHost: true,
        message:
          "dohc could not open this page for editing. Editing starts once the owner's dohc is online.",
        reason: "Editing starts once the owner's dohc is online.",
      },
    });
    try {
      render(<FileInspector workspaceId="ws-1" path="a.md" />);
      const notice = await screen.findByTestId("engine-may-hold-document-notice");
      expect(notice.textContent).toBe("Editing starts once the owner's dohc is online.");
      expect(within(notice).queryByRole("button", { name: "Try again" })).toBeNull();
      expect(within(notice).getByTestId("engine-may-hold-document-ring")).toBeTruthy();
    } finally {
      Object.assign(engineDocState, { liveHostUnavailable: false, sharedWaiting: null });
      if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
    }
  });

  // Try again can only fail while another account is signed in, so the page offers the step that fixes it.
  it("gives the cause of a joined page opened with another account, with Switch account", async () => {
    const read = bridgeMock.readWorkspaceText.getMockImplementation();
    bridgeMock.readWorkspaceText.mockImplementation(async () => ({
      text: "# Plan",
      truncated: false,
    }));
    Object.assign(engineDocState, {
      liveHostUnavailable: true,
      sharedWaiting: {
        state: "other-account",
        message:
          "This computer is signed in as lee@dohc.test, not the account the owner invited. You can still read this page.",
      },
    });
    const onSwitchAccount = vi.fn();
    try {
      render(<FileInspector workspaceId="ws-1" path="a.md" onSwitchAccount={onSwitchAccount} />);
      const notice = await screen.findByTestId("engine-may-hold-document-notice");
      expect(notice.textContent).toBe(
        "This computer is signed in as lee@dohc.test, not the account the owner invited. You can still read this page.Switch account",
      );
      expect(within(notice).queryByRole("button", { name: "Try again" })).toBeNull();
      fireEvent.click(within(notice).getByRole("button", { name: "Switch account" }));
      expect(onSwitchAccount).toHaveBeenCalledOnce();
    } finally {
      Object.assign(engineDocState, { liveHostUnavailable: false, sharedWaiting: null });
      if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
    }
  });

  it("explains that a large non-truncated note opens in Markdown source for edits", async () => {
    render(<FileInspector workspaceId="ws-1" path="a.md" />);
    const notice = await screen.findByTestId("large-note-notice");
    expect(notice.textContent).toBe("This note is over 256 KB. Edits open in Markdown source.");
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
          readOnly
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
      const view = render(<FileInspector workspaceId="ws-1" path="a.md" readOnly={false} />);
      await waitFor(() => expect(reads).toBe(1));

      engineDocState.available = false;
      engineDocState.doc = null;
      view.rerender(<FileInspector workspaceId="ws-1" path="a.md" readOnly={true} />);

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

  it("clears the read-only loading state and shows fresh text if source view is toggled while rereading", async () => {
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
      const view = render(<FileInspector workspaceId="ws-1" path="a.md" readOnly={false} />);
      await waitFor(() => expect(reads).toBe(1));

      engineDocState.available = false;
      engineDocState.doc = null;
      view.rerender(<FileInspector workspaceId="ws-1" path="a.md" readOnly={true} />);
      await waitFor(() => expect(reads).toBe(2));

      fireEvent.keyDown(window, { key: "/", ctrlKey: true });
      expect(screen.queryByText("WALKA1O1")).toBeNull();

      reread.resolve({
        text: "# Note\n\nWALKA1O1 WALKA3O1 WALKC2T1\n",
        truncated: false,
        contentHash: "hash-2",
      });
      const line = await screen.findByText("WALKA1O1 WALKA3O1 WALKC2T1");
      expect(line.closest('[role="textbox"][aria-readonly="true"]')).toBeTruthy();
    } finally {
      engineDocState.available = prevAvailable;
      engineDocState.doc = prevDoc;
      liveDoc.destroy();
      if (read) bridgeMock.readWorkspaceText.mockImplementation(read);
    }
  });
});
