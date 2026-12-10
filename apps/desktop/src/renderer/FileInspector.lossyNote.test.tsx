// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { cleanup, render as renderBare, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { DohcDesktopBridge, EngineYDocLineageReplacementEvent } from "../ipc/bridgeContract";
import { settleAfterUnmount } from "./FileInspector.draft-fixture";
import { captureHeldLiveMessage } from "../ipc/errorWords";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

setupFileInspectorTests();

// A lossy note shows in read mode, whose renderer loads lazily. Loading it
// once here keeps a cold transform out of the first test's wait.
beforeAll(async () => {
  await import("./markdown/IncrementalMarkdownDocument");
}, 60_000);

afterEach(async () => {
  cleanup();
  await settleAfterUnmount();
  vi.unstubAllGlobals();
});

// Two forms the editor keeps as written, and two it can't hold.
const LOSSY = [
  "# Readme",
  "",
  "<details>",
  "<summary>More</summary>",
  "",
  "Hidden.",
  "</details>",
  "",
  "See [the docs][docs].",
  "",
  "![logo](/docs/logo.png)",
  "",
  "1. Run this:",
  "",
  "       pnpm install",
  "",
  "[docs]: https://example.com/docs",
  "",
].join("\n");
const WRITTEN = `${yDocToMarkdown(markdownToYDoc("# Plan\n\n- [ ] Book flights\n\n**Budget:** $1,200\n"))}\n`;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

type EngineHead = { sha256?: string | null; committed?: true };
type RemoteUpdateListener = (event: {
  sessionId: string;
  update: Uint8Array;
  head?: EngineHead;
  lineageGeneration: number;
}) => void;
const remoteUpdateListeners = new Set<RemoteUpdateListener>();
const lineageReplacementListeners = new Set<(event: EngineYDocLineageReplacementEvent) => void>();
const noticeListeners = new Set<() => void>();

function bridgeFor(reads: Array<{ text: string; contentHash: string }>) {
  let read = 0;
  remoteUpdateListeners.clear();
  lineageReplacementListeners.clear();
  noticeListeners.clear();
  const bridgeMock = {
    platform: "linux" as const,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      ...reads[Math.min(read++, reads.length - 1)]!,
      truncated: false,
    })),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: "f".repeat(64),
    })),
    openFileExternally: vi.fn(async () => undefined),
    listFileChats: vi.fn<DohcDesktopBridge["listFileChats"]>(async () => ({
      fileObjectId: "object-1",
      threads: [],
    })),
    listEngineMoments: vi.fn(async (): Promise<unknown> => ({ moments: [{ id: "moment-1" }] })),
    readEngineMoment: vi.fn(async (): Promise<unknown> => ({ moment: { afterText: LOSSY } })),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    openEngineYDocSession: vi.fn(
      async (_payload: {
        sessionId: string;
        allowLossySourceSha256?: string;
      }): Promise<{
        available: true;
        initialUpdate: Uint8Array;
        lineageGeneration: number;
        headSha256?: string;
      }> => ({
        available: true,
        initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc(WRITTEN)),
        lineageGeneration: 1,
      }),
    ),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn((listener: RemoteUpdateListener) => {
      remoteUpdateListeners.add(listener);
      return () => {
        remoteUpdateListeners.delete(listener);
      };
    }),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(
      (listener: (event: EngineYDocLineageReplacementEvent) => void) => {
        lineageReplacementListeners.add(listener);
        return () => {
          lineageReplacementListeners.delete(listener);
        };
      },
    ),
    acknowledgeEngineYDocLineageReplacement: vi.fn(async () => ({
      accepted: true as const,
      updates: [],
    })),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
    readHeldChange: vi.fn<DohcDesktopBridge["readHeldChange"]>(async () => ({ change: null })),
    onNoticesChanged: vi.fn((listener: () => void) => {
      noticeListeners.add(listener);
      return () => {
        noticeListeners.delete(listener);
      };
    }),
  };
  vi.stubGlobal("dohcDesktop", bridgeMock);
  return bridgeMock;
}

describe("a lossy note", () => {
  it("opens read-only from the file's text, with no engine session", async () => {
    const bridge = bridgeFor([{ text: LOSSY, contentHash: "a".repeat(64) }]);
    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    const notice = await screen.findByTestId("lossy-note-notice");
    expect(notice.textContent).toContain("This note has parts dohc cannot save without rewriting.");
    await waitFor(() =>
      expect(screen.getByTestId("view-markdown").textContent).toContain("See the docs."),
    );
    expect(screen.getByTestId("markdown-edit-toggle").getAttribute("aria-disabled")).toBe("true");
    expect(
      screen
        .getByRole("button", {
          name: "Edit",
          description: "This note has parts dohc cannot save without rewriting.",
        })
        .getAttribute("title"),
    ).toBe("This note has parts dohc cannot save without rewriting.");
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    expect(screen.queryByTestId("properties-panel")).toBeNull();
    expect(bridge.openEngineYDocSession).not.toHaveBeenCalled();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("offers no Edit anyway in a received share, whose session drops the consent", async () => {
    const bridge = bridgeFor([{ text: LOSSY, contentHash: sha(LOSSY) }]);
    const user = userEvent.setup();
    render(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        allows={pathAllows({ shareView: true, shareViewWritable: true }, "a.md")}
      />,
    );

    const notice = await screen.findByTestId("lossy-note-notice");
    expect(notice.textContent).toContain("This note has parts dohc cannot save without rewriting.");
    expect(screen.queryByTestId("lossy-note-edit-anyway")).toBeNull();
    await user.click(screen.getByTestId("lossy-note-open-externally"));
    expect(bridge.openFileExternally).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "a.md",
    });
    expect(bridge.openEngineYDocSession).not.toHaveBeenCalled();
  });

  it("warns before Edit anyway, and opens the editor only once the person confirms", async () => {
    const bridge = bridgeFor([{ text: LOSSY, contentHash: sha(LOSSY) }]);
    // The session opens on the bytes the person read, so consent covers it.
    bridge.openEngineYDocSession.mockResolvedValue({
      available: true,
      initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc(WRITTEN)),
      lineageGeneration: 1,
      headSha256: sha(LOSSY),
    });
    const user = userEvent.setup();
    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    await user.click(await screen.findByTestId("lossy-note-edit-anyway"));
    const dialog = screen.getByRole("dialog", { name: "Edit this note anyway?" });
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "Saving rewrites the parts dohc cannot keep as written. History keeps the original.",
      ),
    );
    expect(bridge.listEngineMoments).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      objectId: "object-1",
      limit: 1,
    });
    expect(bridge.readEngineMoment).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      momentId: "moment-1",
    });
    await user.click(screen.getByTestId("lossy-note-edit-anyway-cancel"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bridge.openEngineYDocSession).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("lossy-note-edit-anyway"));
    await user.click(screen.getByTestId("lossy-note-edit-anyway-confirm"));
    await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("markdown-editor").getAttribute("contenteditable")).toBe("true"),
    );
    expect(screen.queryByTestId("lossy-note-notice")).toBeNull();
  });

  it("shows the hold when capture holds the note, with no Edit anyway", async () => {
    const bridge = bridgeFor([{ text: LOSSY, contentHash: sha(LOSSY) }]);
    const retry = vi.fn();
    const user = userEvent.setup();
    render(<FileInspector workspaceId="ws-1" path="a.md" captureHeld onRetryHeldCapture={retry} />);

    const notice = await screen.findByTestId("engine-may-hold-document-notice");
    expect(notice.textContent).toContain(captureHeldLiveMessage("a.md"));
    await waitFor(() =>
      expect(screen.getByTestId("view-markdown").textContent).toContain("See the docs."),
    );
    expect(screen.queryByTestId("lossy-note-notice")).toBeNull();
    expect(screen.queryByTestId("lossy-note-edit-anyway")).toBeNull();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledWith("a.md");
    await user.click(screen.getByTestId("lossy-note-open-externally"));
    expect(bridge.openFileExternally).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "a.md",
    });
    expect(bridge.openEngineYDocSession).not.toHaveBeenCalled();
  });

  it("shows a failed read with Try again, and opens no session until a read checks the note", async () => {
    const bridge = bridgeFor([{ text: WRITTEN, contentHash: "c".repeat(64) }]);
    bridge.readWorkspaceText.mockRejectedValueOnce(new Error("EBUSY: resource busy or locked"));
    const user = userEvent.setup();
    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    await screen.findByText("dohc could not read this file.");
    expect(bridge.openEngineYDocSession).not.toHaveBeenCalled();
    expect(bridge.applyEngineYDocUpdate).not.toHaveBeenCalled();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("file-read-retry"));
    await waitFor(() =>
      expect(screen.getByTestId("markdown-editor").getAttribute("contenteditable")).toBe("true"),
    );
    expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1);
  });
});
