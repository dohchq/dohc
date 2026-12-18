// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

// The editor module fails to load here, so `wysiwygRef.current` is null while
// the engine document is live and bound. That is the state this file is
// about, and it is a real one: an editor chunk that fails to load, and the
// error boundary a crashed editor falls back to, both leave the document
// header — and its export menu — over an unmounted serializer. It is mocked
// at module scope because the editor's load is shared by the whole file.
vi.mock("./editor/MarkdownEditor", () => Promise.reject(new Error("editor chunk failed to load")));

import { markdownToYDoc } from "@dohc/ydoc-projection";
import { FileInspector } from "./FileInspector";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { disposeEngineDocLeasesForTests } from "./collab/engineDocLease";
import { EDGE_MARKDOWN } from "./markdown/frontmatter.edge-fixture";

const DOC_MARKDOWN = "# Plan\n\nBody from the last read.\n";

function engineBridge(
  markdown: string,
  options?: { available?: boolean; engineMayHoldDocument?: boolean; captureHeld?: boolean },
) {
  const serverDoc = markdownToYDoc(markdown);
  return {
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn(async () => ({
      text: markdown,
      truncated: false,
      contentHash: "c".repeat(64),
    })),
    writeWorkspaceText: vi.fn(async () => ({ path: "a.md", recorded: true })),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    openEngineYDocSession: vi.fn(async () => {
      if (options?.captureHeld) return { available: false, captureHeld: true };
      if (options?.engineMayHoldDocument === true) {
        return { available: false, engineMayHoldDocument: true };
      }
      return options?.available === false
        ? { available: false }
        : {
            available: true,
            initialUpdate: Y.encodeStateAsUpdate(serverDoc),
            lineageGeneration: 1,
          };
    }),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
    exportDocumentFile: vi.fn(
      async (_payload: {
        workspaceId: string;
        suggestedName: string;
        content: string;
        kind: string;
      }) => ({ saved: true }),
    ),
  };
}

function stubEditorGlobals() {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

beforeEach(stubEditorGlobals);

afterEach(async () => {
  cleanup();
  await disposeEngineDocLeasesForTests();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// The empty-cache guard is one instance of the rule, not the rule.
// A live engine document is canonical (AGENTS.md product invariant) and
// `props.body` is the markdown cache beside it. It lags every edit the Y.Doc
// has taken since the read, and it is empty on the failed-read recovery path.
// Exporting it while the only serializer of the canonical doc is
// unmounted writes a file that is not the user's document, and says it saved.
describe("engine-mode export with no mounted serializer", () => {
  it.each([
    ["plain", DOC_MARKDOWN],
    ["shared-type frontmatter", EDGE_MARKDOWN],
  ])(
    "refuses the export while the engine document has no serializer (%s)",
    async (_name, markdown) => {
      const user = userEvent.setup();
      const bridge = engineBridge(markdown);
      vi.stubGlobal("dohcDesktop", bridge);

      render(<FileInspector workspaceId="ws-1" path="a.md" />);

      await screen.findByTestId("markdown-source-toggle");
      expect(screen.queryByTestId("markdown-editor")).toBeNull();

      await user.click(screen.getByTestId("document-menu-trigger"));
      await user.click(screen.getByTestId("document-menu-item-export-markdown"));

      expect(
        await screen.findByText("Document not open"),
        "gate the refusal on an empty cache -> the stale read body is exported as if it were the live document.",
      ).toBeTruthy();
      expect(bridge.exportDocumentFile).not.toHaveBeenCalled();
    },
  );
});
