import { createHash } from "node:crypto";
import { documentEditUpdate, markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { idleEngineDoc } from "./FileInspector.engine-fixture";
import { resetGuardedExits } from "./RecoveryCloseGuard";
import { stubEditorGlobals } from "./FileInspector.editor-fixture";
import { FileInspector } from "./FileInspector";

// No file head, so a check judges the witness alone.
const engineDocState = { ...idleEngineDoc(), headSha256: null };

vi.mock("./collab/useEngineDoc", () => ({
  useEngineDoc: () => engineDocState,
}));

vi.mock("./editor/artifactSource", () => ({
  prepareArtifactSource: () => undefined,
  projectArtifactSource: vi.fn(async (doc: Y.Doc) =>
    (await import("@dohc/ydoc-projection")).yDocToArtifactMarkdown(doc),
  ),
}));
const LIVE_BODY = "# Live engine body\n";
vi.mock("./editor/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef<{
    focus: () => void;
    caret: () => number | null;
    getMarkdown: () => string;
  }>(function MarkdownEditorStub(_props, ref) {
    useImperativeHandle(ref, () => ({
      focus: () => {},
      caret: () => null,
      getMarkdown: () => LIVE_BODY,
    }));
    return <div data-testid="editor-stub" />;
  }),
}));

vi.mock("./PropertiesPanel", () => ({
  PropertiesPanel: () => <div data-testid="properties-stub" />,
}));

vi.mock("./PageIdentity", () => ({
  PageIdentity: () => <div data-testid="page-identity-stub" />,
}));

const writeText = vi.fn(async () => {});

describe("Markdown source and export from the live document", () => {
  const bridgeMock = {
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn(async () => ({
      text: "# Stale disk body\n",
      truncated: false,
      contentHash: "c".repeat(64),
    })),
    writeWorkspaceText: vi.fn(async () => ({ path: "a.md", recorded: true })),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    readHeldChange: vi.fn(async () => ({ change: null })),
    onNoticesChanged: vi.fn(() => () => undefined),
    reloadRenderer: vi.fn(async () => undefined),
  };

  beforeEach(() => {
    engineDocState.available = true;
    engineDocState.doc = markdownToYDoc(LIVE_BODY);
    engineDocState.saveState = { kind: "saved-here" };
    stubEditorGlobals();
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });

  afterEach(() => {
    cleanup();
    resetGuardedExits();
    vi.doUnmock("./editor/import-export");
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    engineDocState.available = false;
    engineDocState.doc = null;
  });

  async function openSource() {
    const user = userEvent.setup();
    const report = vi.fn();
    render(<FileInspector workspaceId="ws-1" path="a.md" onButtonError={report} />);
    await screen.findByTestId("editor-stub");
    await user.click(await screen.findByTestId("markdown-source-toggle"));
    await waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(screen.queryByText("Loading source…")).toBeNull();
    return { user, report };
  }

  it("offers a guarded reload when Chromium cannot fetch the source module", async () => {
    vi.doMock("./editor/import-export", () => {
      throw new TypeError("Failed to fetch dynamically imported module: file:///app/Source.js");
    });
    const { user, report } = await openSource();
    expect(bridgeMock.reloadRenderer).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Reload dohc" }));
    expect(bridgeMock.reloadRenderer).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(
      "dohc could not open the Markdown source.",
      expect.any(Error),
      null,
    );
  });

  it("retries a failed Markdown projection without reloading the app", async () => {
    const serialize = vi.fn(yDocToMarkdown).mockImplementationOnce(() => {
      throw new Error("Projection failed");
    });
    vi.doMock("./editor/import-export", () => ({ yDocToMarkdown: serialize }));
    const { user, report } = await openSource();
    expect(report).toHaveBeenCalledWith(
      "dohc could not open the Markdown source.",
      expect.any(Error),
      expect.any(Function),
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("markdown-source-view");
    expect(serialize).toHaveBeenCalledTimes(2);
    expect(bridgeMock.reloadRenderer).not.toHaveBeenCalled();
  });

  it("copies the witnessed settled artifact from the live Y.Doc", async () => {
    const source = '---\nzebra: last\ntitle: "Outside"\nalpha: first\n---\n\n- one\n- two\n\n';
    const doc = markdownToYDoc(source);
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    doc.getMap("meta").set("dohcMarkdownSource", source);
    doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(source));
    doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
    engineDocState.doc = doc;
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await screen.findByTestId("editor-stub");
    await user.click(screen.getByTestId("document-menu-trigger"));
    await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(source));

    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    remote.getMap("frontmatter").set("title", "Remote title");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    writeText.mockClear();
    await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(yDocToMarkdown(doc)));

    Y.applyUpdate(
      doc,
      documentEditUpdate(
        Y.encodeStateAsUpdate(doc),
        { find: "- one", replacement: "- Edited one" },
        { keepBlocks: true },
      )!,
    );
    expect(yDocToMarkdown(doc)).toContain("- Edited one");
    writeText.mockClear();
    await user.click(screen.getByTestId("document-menu-item-copy-markdown"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(yDocToMarkdown(doc)));
    remote.destroy();
  });
});
