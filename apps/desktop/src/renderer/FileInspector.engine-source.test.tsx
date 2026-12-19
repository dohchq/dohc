// @vitest-environment jsdom
import { engineSaveState } from "../workspaces/engineYDocSaveState";
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { isLossyMarkdown } from "@dohc/ydoc-projection/lossy-markdown";
import { FileInspector } from "./FileInspector";
import { NO_REFRESH_CAUSES } from "./refreshCauses";
import { pathAllows } from "./shell/pathAllows";
import { replaceYDocWithMarkdown } from "./FileInspector.remote-fixture";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import {
  codeEditorText,
  replaceCodeEditorText,
  stubEditorGlobals,
  findSourceEditor,
  findEnabledMarkdownEditToggle,
  openSourceView,
} from "./FileInspector.editor-fixture";
import {
  settleAfterUnmount,
  resetOrphanedDraftsAndSettle,
  TEST_CONTENT_HASH,
} from "./FileInspector.draft-fixture";

vi.mock("./shell/useDocumentSaveNotices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shell/useDocumentSaveNotices")>();
  return { ...actual, reportLiveHostRefusal: vi.fn(actual.reportLiveHostRefusal) };
});

const artifactWorker = vi.hoisted(() => ({ fails: false }));
vi.mock("./editor/artifactSource", () => ({
  prepareArtifactSource: () => undefined,
  projectArtifactSource: async (doc: Y.Doc) => {
    if (artifactWorker.fails) throw new Error("worker failed");
    return (await import("@dohc/ydoc-projection")).yDocToArtifactMarkdown(doc);
  },
}));
import { forgedSources } from "../../../../packages/ydoc-projection/src/artifact-witness.fixture.ts";

setupFileInspectorTests();

describe("engine markdown source view", () => {
  const DOC_MARKDOWN = "---\ntitle: Plan\nstatus: draft\n---\n\n# Plan\n\nBase paragraph.\n";

  function makeEngineBridge(markdown: string) {
    const serverDoc = markdownToYDoc(markdown);
    const remoteListeners = new Set<
      (event: { sessionId: string; update: Uint8Array; lineageGeneration: number }) => void
    >();
    const saveStateListeners = new Set<
      (event: {
        sessionId: string;
        state: import("@dohc/workspace-contracts/save-state").SaveState;
        access?: "read-only" | "deleted" | "object-changed";
        readOnlyCause?: import("../ipc/bridgeContract").ReadOnlyTransitionCause;
        seq: number;
      }) => void
    >();
    let sessionId = "";
    const bridgeMock = {
      platform: "linux" as const,
      onWorkspaceActivity: vi.fn(() => () => undefined),
      readHeldChange: vi.fn(async () => ({ change: null })),
      onNoticesChanged: vi.fn(() => () => undefined),
      readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
        text: markdown,
        truncated: false,
        contentHash: TEST_CONTENT_HASH,
      })),
      writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
        status: "written",
        contentHash: TEST_CONTENT_HASH,
      })),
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
        async (payload: {
          sessionId: string;
        }): Promise<{
          available: boolean;
          initialUpdate?: Uint8Array;
          lineageGeneration?: number;
          headSha256?: string;
        }> => {
          sessionId = payload.sessionId;
          return {
            available: true,
            initialUpdate: Y.encodeStateAsUpdate(serverDoc),
            lineageGeneration: 1,
          };
        },
      ),
      applyEngineYDocUpdate: vi.fn<DohcDesktopBridge["applyEngineYDocUpdate"]>(async () => ({
        accepted: true,
      })),
      closeEngineYDocSession: vi.fn(async () => undefined),
      onEngineYDocRemoteUpdate: vi.fn(
        (
          listener: (event: {
            sessionId: string;
            update: Uint8Array;
            lineageGeneration: number;
          }) => void,
        ) => {
          remoteListeners.add(listener);
          return () => remoteListeners.delete(listener);
        },
      ),
      onEngineYDocOwnerHandoff: () => () => undefined,
      prepareEngineYDocOwnerHandoff: async () => undefined,
      onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
      // The engine editor subscribes to real settle outcomes on mount (the
      // save indicator is no longer a timer). Without this the hook throws
      // "onEngineYDocSaveState is not a function" the moment an enabled
      // engine document renders.
      onEngineYDocSaveState: vi.fn(
        (
          listener: (event: {
            sessionId: string;
            state: import("@dohc/workspace-contracts/save-state").SaveState;
            access?: "read-only" | "deleted" | "object-changed";
            readOnlyCause?: import("../ipc/bridgeContract").ReadOnlyTransitionCause;
            seq: number;
          }) => void,
        ) => {
          saveStateListeners.add(listener);
          return () => saveStateListeners.delete(listener);
        },
      ),
    };
    const pushRemoteMarkdown = (next: string) => {
      const before = Y.encodeStateVector(serverDoc);
      replaceYDocWithMarkdown(serverDoc, next);
      const update = Y.encodeStateAsUpdate(serverDoc, before);
      for (const listener of remoteListeners) {
        listener({ sessionId, update, lineageGeneration: 1 });
      }
    };
    const pushSaveState = (
      state: "settling" | "saved" | "error" | "deleted" | "object-changed" | "read-only",
      seq: number,
      readOnlyCause?: import("../ipc/bridgeContract").ReadOnlyTransitionCause,
    ) => {
      for (const listener of saveStateListeners)
        listener({ sessionId, ...engineSaveState(state), seq, readOnlyCause });
    };
    return {
      bridgeMock,
      pushRemoteMarkdown,
      pushSaveState,
    };
  }

  beforeEach(() => {
    stubEditorGlobals();
    // The reopen-refusal test below captures a set-aside draft into the
    // module store — do not leak it across tests.
    resetOrphanedDrafts();
  });

  afterEach(async () => {
    cleanup();
    await settleAfterUnmount();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await resetOrphanedDraftsAndSettle();
  });

  it.each([forgedSources.at(-1)!])("source view keeps markup inert: %s", async (source) => {
    const doc = markdownToYDoc(source);
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    doc.getMap("meta").set("dohcMarkdownSource", source);
    doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(source));
    doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
    const { bridgeMock } = makeEngineBridge(source);
    // Lossy notes need explicit consent for the source and session head.
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: source,
      truncated: false,
      contentHash: sha(source),
    });
    bridgeMock.openEngineYDocSession.mockResolvedValue({
      available: true,
      initialUpdate: Y.encodeStateAsUpdate(doc),
      lineageGeneration: 1,
      headSha256: sha(source),
    });
    vi.stubGlobal("dohcDesktop", bridgeMock);
    render(<FileInspector workspaceId="ws-1" path="a.md" />);
    if (isLossyMarkdown(source)) {
      fireEvent.click(await screen.findByTestId("lossy-note-edit-anyway"));
      fireEvent.click(await screen.findByTestId("lossy-note-edit-anyway-confirm"));
      await waitFor(() =>
        expect(bridgeMock.openEngineYDocSession).toHaveBeenCalledWith(
          expect.objectContaining({ allowLossySourceSha256: sha(source) }),
        ),
      );
    }
    fireEvent.click(await screen.findByTestId("markdown-source-toggle"));
    const sourceView = await screen.findByTestId("view-markdown-source");
    await waitFor(() => expect(codeEditorText(sourceView)).toBe(yDocToMarkdown(doc)));
    expect(sourceView.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    expect(sourceView.querySelector("script, iframe, img")).toBeNull();
    doc.destroy();
  });

  it("on a canvas page, Ctrl+/ answers once someone works in the page, until they work elsewhere", async () => {
    const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
    vi.stubGlobal("dohcDesktop", bridgeMock);
    render(
      <>
        <button>Elsewhere</button>
        <FileInspector workspaceId="ws-1" path="a.md" autoFocus={false} />
      </>,
    );
    const toggle = await screen.findByTestId("markdown-source-toggle");
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    const press = () =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "/", ctrlKey: true });

    screen.getByRole("button", { name: "Elsewhere" }).focus();
    press();
    expect(screen.queryByTestId("view-markdown-source")).toBeNull();

    toggle.focus();
    press();
    expect(await screen.findByTestId("view-markdown-source")).toBeTruthy();

    // Showing the source hides the editor, and focus falls to the body.
    toggle.blur();
    press();
    await waitFor(() => expect(screen.queryByTestId("view-markdown-source")).toBeNull());

    screen.getByRole("button", { name: "Elsewhere" }).focus();
    toggle.blur();
    press();
    expect(screen.queryByTestId("view-markdown-source")).toBeNull();
  });

  it("does not recreate a live file that disappeared after the renderer read it", async () => {
    const user = userEvent.setup();
    const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
    const openEngineYDocSession = vi.fn(async () => ({
      available: false,
      documentUnavailable: true,
    }));
    vi.stubGlobal("dohcDesktop", {
      ...bridgeMock,
      openEngineYDocSession,
    });

    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    const notice = await screen.findByTestId("file-unavailable");
    expect(notice.textContent).toContain("This file is no longer available at this path.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(openEngineYDocSession).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("keeps a rejected switch reread write-blocked and recovers the unmounted draft", async () => {
    const firstBody = "# Old version\n\nOld paragraph.\n";
    const typedBody = `${firstBody}\nTyped after the reopen settled.`;
    const { bridgeMock } = makeEngineBridge(firstBody);
    let rejectSecondRead!: (reason?: unknown) => void;
    let reads = 0;
    bridgeMock.readWorkspaceText.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) {
        return {
          text: firstBody,
          truncated: false,
          contentHash: TEST_CONTENT_HASH,
        };
      }
      return await new Promise<never>((_resolve, reject) => {
        rejectSecondRead = reject;
      });
    });
    bridgeMock.openEngineYDocSession.mockResolvedValue({
      available: false,
      initialUpdate: new Uint8Array(),
    });
    vi.stubGlobal("dohcDesktop", bridgeMock);
    const user = userEvent.setup();

    const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await screen.findByTestId("view-markdown");
    await openSourceView();
    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 1 }}
      />,
    );
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => expect(bridgeMock.openEngineYDocSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());

    const pendingSource = await findSourceEditor();
    replaceCodeEditorText(pendingSource, typedBody);
    expect(pendingSource.value).toBe(typedBody);

    await act(async () => {
      rejectSecondRead(new Error("read failed"));
      await Promise.resolve();
    });
    await screen.findByText("dohc could not read this file.");
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    const copies = await screen.findAllByTestId("orphaned-draft-copy");
    await user.click(copies[copies.length - 1]!);
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(typedBody));
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  // Typing during the open wait arms an 800ms autosave and leaves a pending
  // draft. When the refusal arrives, `readOnly` flips false->true. If
  // `readOnly` were a dependency of the unmount-flush effect, React would run
  // that effect's previous cleanup, whose closure captured
  // `readOnly === false`, walk past its own guard, and write the phantom.
  // Turning the document read-only would itself be the write.
  //
  // The refusal must therefore discard the draft, and the flush must not
  // re-run on the transition. Both routes are covered here: the write on the
  // transition, and the 800ms timer that was already scheduled.
  it("writes nothing when a document the user typed into turns read-only while it stays mounted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
      vi.stubGlobal("dohcDesktop", {
        ...bridgeMock,
        openEngineYDocSession: vi.fn(async () => ({ available: false })),
      });

      const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);
      await user.click(await findEnabledMarkdownEditToggle());
      await user.type(await screen.findByTestId("markdown-editor"), "typed");
      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

      // The shell turns the path read-only (a share mount lands on it). The
      // document STAYS MOUNTED, so no unmount clears the armed autosave.
      view.rerender(
        <FileInspector
          workspaceId="ws-1"
          path="a.md"
          allows={pathAllows({ shareView: true }, "a.md")}
        />,
      );
      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
