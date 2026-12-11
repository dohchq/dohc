// @vitest-environment jsdom
import { engineSaveState } from "../workspaces/engineYDocSaveState";
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { captureOrphanedDraft, resetOrphanedDrafts } from "./orphanedDrafts";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { CONNECTION_LOST_REASON, LIVE_STOPPED_REASON } from "./readOnlyReasons";
import { reportLiveHostRefusal } from "./shell/useDocumentSaveNotices";
import { outsideVersionWaitingMessage } from "../ipc/errorWords";
import {
  textEditorContent,
  codeEditorText,
  replaceCodeEditorText,
  codeEditorTestHost,
  advanceAutosaveDebounce,
  useAutoAdvancingFakeTimers,
  stubEditorGlobals,
  findSourceEditor,
  findEnabledMarkdownEditToggle,
  toggleSourceOnce,
  type CodeEditorTestHost,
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

  /**
   * Put a draft in the document through the source editor, which is the
   * surface these draft tests actually mean.
   *
   * ProseMirror's `mousedown` calls `elementFromPoint`, which jsdom does not
   * implement, so `vitest.setup.ts` stubs hit testing. This helper keeps the
   * tests on the source surface instead of whichever editor happened to
   * mount first.
   */
  async function typeIntoSourceEditor(value: string): Promise<CodeEditorTestHost> {
    // Read -> WYSIWYG -> source: the surface may start in any of the three,
    // so step until CodeMirror mounts.
    for (let step = 0; step < 4; step += 1) {
      const candidate = screen.queryByTestId("markdown-editor");
      if (candidate?.classList.contains("dohc-code-editor")) {
        await textEditorContent(candidate);
        replaceCodeEditorText(candidate, value);
        return codeEditorTestHost(candidate);
      }
      fireEvent.click(screen.getByTestId("markdown-edit-toggle"));
      await act(async () => {
        await Promise.resolve();
      });
    }
    throw new Error("The source editor never appeared.");
  }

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
      fireEvent.click(screen.getByTestId("lossy-note-edit-anyway-confirm"));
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

  async function endAccessAfterTyping() {
    const user = userEvent.setup();
    const { bridgeMock, pushSaveState } = makeEngineBridge(DOC_MARKDOWN);
    vi.stubGlobal("dohcDesktop", bridgeMock);
    captureOrphanedDraft("ws-1", "a.md", "Older set-aside text");
    const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await screen.findByTestId("markdown-source-toggle");

    await user.type(screen.getByTestId("page-title"), " Recipient continued.");
    const deliveredSeq = () => bridgeMock.applyEngineYDocUpdate.mock.lastCall?.[0].seq ?? 0;
    await waitFor(() => expect(deliveredSeq()).toBeGreaterThan(0));
    act(() => pushSaveState("read-only", 0));
    await waitFor(() =>
      expect(screen.getByTestId("markdown-editor").getAttribute("contenteditable")).toBe("false"),
    );

    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        allows={pathAllows({ shareView: true }, "a.md")}
      />,
    );
    await waitFor(() => expect(screen.queryByTestId("markdown-source-toggle")).toBeNull());
    expect(screen.getByTestId("markdown-edit-toggle").getAttribute("aria-disabled")).toBe("true");
    const reason = screen.getByTestId("markdown-save-state").getAttribute("title")!;
    expect(
      screen.getByRole("button", { name: "Edit", description: reason }).getAttribute("title"),
    ).toBe(reason);
    const delivered = bridgeMock.applyEngineYDocUpdate.mock.calls.length;
    await user.type(screen.getByTestId("page-title"), " Typed after access stopped.");
    expect(bridgeMock.applyEngineYDocUpdate).toHaveBeenCalledTimes(delivered);
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
    expect(document.querySelector('[contenteditable="true"]')).toBeNull();
    return { user };
  }

  it("keeps an unsaved edit copyable and explained after access ends", async () => {
    const { user } = await endAccessAfterTyping();

    expect(screen.getByTestId("markdown-save-state").dataset.state).toBe("recovery");
    const notices = screen.getAllByTestId("orphaned-draft-notice");
    expect(notices.map((notice) => notice.querySelector("span")?.textContent)).toEqual([
      "This document reopened before your last edit saved. Copy your edits to keep them.",
      "This file became read-only before your edits saved. Copy your edits to keep them.",
    ]);
    await user.click(within(notices[1]!).getByTestId("orphaned-draft-copy"));
    await waitFor(async () =>
      expect(await navigator.clipboard.readText()).toBe(
        "---\ntitle: Plan Recipient continued.\nstatus: draft\n---\n\n# Plan\n\nBase paragraph.\n",
      ),
    );
  });

  it("keeps a delete-window open refusal retryable and operation-aware", async () => {
    const operation = "delete" as const;
    const message = "dohc is still deleting a.md.";
    const user = userEvent.setup();
    const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
    const openBound = bridgeMock.openEngineYDocSession;
    let removalInProgress = true;
    const refusedBridge = {
      ...bridgeMock,
      openEngineYDocSession: vi.fn(async (...args: Parameters<typeof openBound>) =>
        removalInProgress
          ? {
              available: false,
              removalInProgress: { operation, message },
            }
          : await openBound(...args),
      ),
    };
    vi.stubGlobal("dohcDesktop", refusedBridge);

    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    const notice = await screen.findByTestId("engine-removal-in-progress-notice");
    expect(notice.getAttribute("data-operation")).toBe(operation);
    expect(notice.textContent).toContain(`${message} Wait for it to finish.`);
    expect(screen.queryByTestId("deleted-while-editing-notice")).toBeNull();
    expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull();
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(true);
    expect(await screen.findByLabelText("Property status value")).toHaveProperty("readOnly", true);
    expect(screen.queryByTestId("property-add")).toBeNull();
    removalInProgress = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("markdown-source-toggle");
    expect(screen.queryByTestId("engine-removal-in-progress-notice")).toBeNull();
    expect(screen.queryByTestId("deleted-while-editing-notice")).toBeNull();
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(false);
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

  // The engine open hit its retry deadline. Like notInVersion, this
  // must not downgrade to the writable plain editor — the engine may still
  // bind the document, and a plain autosave meanwhile would write to disk
  // behind it. The document stays readable, read-only, with the
  // reason stated and a retry that issues a fresh open.
  it.each([
    { cause: "reconnecting", label: "Connection lost", reason: CONNECTION_LOST_REASON },
    { cause: "live-stopped", label: "Read-only", reason: LIVE_STOPPED_REASON },
  ] as const)(
    "says $label when live editing drops ($cause), and Reopen opens a fresh session that takes edits",
    async ({ cause, label, reason }) => {
      const user = userEvent.setup();
      const { bridgeMock, pushSaveState } = makeEngineBridge(DOC_MARKDOWN);
      vi.stubGlobal("dohcDesktop", bridgeMock);
      render(<FileInspector workspaceId="ws-1" path="a.md" />);
      await screen.findByTestId("markdown-source-toggle");

      act(() => pushSaveState("read-only", 0, cause));
      await waitFor(() =>
        expect(screen.getByTestId("markdown-save-state").textContent).toContain(label),
      );
      expect(screen.getByTestId("markdown-save-state").getAttribute("title")).toBe(reason);
      expect(bridgeMock.openEngineYDocSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reportLiveHostRefusal).mock.lastCall).toEqual([
        "ws-1",
        "a.md",
        expect.objectContaining({ reason: reason.split(" Choose")[0], quiet: false }),
      ]);

      await user.click(screen.getByRole("button", { name: "Reopen" }));
      await waitFor(() => expect(bridgeMock.openEngineYDocSession).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull());
      await waitFor(() =>
        expect(vi.mocked(reportLiveHostRefusal).mock.lastCall).toEqual(["ws-1", "a.md", null]),
      );
      const reopened = bridgeMock.openEngineYDocSession.mock.calls[1]![0].sessionId;
      await user.type(screen.getByTestId("page-title"), " Again.");
      await waitFor(() =>
        expect(bridgeMock.applyEngineYDocUpdate.mock.lastCall?.[0].sessionId).toBe(reopened),
      );
    },
  );

  it("holds editing with one sentence when the engine refuses to open a note, and opens it after Try again", async () => {
    const user = userEvent.setup();
    const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
    const openBound = bridgeMock.openEngineYDocSession;
    let refused = true;
    const openEngineYDocSession = vi.fn(async (...args: Parameters<typeof openBound>) =>
      refused
        ? { available: false, engineRefusedOpen: { detail: "INVALID_PARAMS owner-outbox-frozen" } }
        : await openBound(...args),
    );
    vi.stubGlobal("dohcDesktop", { ...bridgeMock, openEngineYDocSession });

    render(<FileInspector workspaceId="ws-1" path="a.md" />);

    const notice = await screen.findByTestId("engine-may-hold-document-notice");
    expect(notice.textContent).toBe(
      "dohc could not open this page for editing. You can still read it.Try again",
    );
    expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph.");
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(true);
    const toggle = screen.getByTestId("markdown-edit-toggle");
    expect(toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    await user.click(within(notice).getByRole("button", { name: "Copy details" }));
    await waitFor(async () =>
      expect(await navigator.clipboard.readText()).toBe("INVALID_PARAMS owner-outbox-frozen"),
    );
    expect(openEngineYDocSession).toHaveBeenCalledOnce();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    refused = false;
    await user.click(within(notice).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("markdown-source-toggle");
    expect(openEngineYDocSession).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("engine-may-hold-document-notice")).toBeNull();
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(false);
  });

  it("holds a note read-only until History records its change made outside dohc, and opens it after Reload", async () => {
    const user = userEvent.setup();
    const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
    const openBound = bridgeMock.openEngineYDocSession;
    let waiting = true;
    const openEngineYDocSession = vi.fn(async (...args: Parameters<typeof openBound>) =>
      waiting ? { available: false, outsideWriteWaiting: true } : await openBound(...args),
    );
    vi.stubGlobal("dohcDesktop", { ...bridgeMock, openEngineYDocSession });
    const onButtonError = vi.fn();

    render(<FileInspector workspaceId="ws-1" path="a.md" onButtonError={onButtonError} />);

    const notice = await screen.findByTestId("changed-outside-notice");
    expect(onButtonError).toHaveBeenCalledWith(
      outsideVersionWaitingMessage("a.md"),
      expect.any(Error),
      expect.any(Function),
      "outside-write-waiting:ws-1:a.md",
    );
    await waitFor(() =>
      expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph."),
    );
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(true);
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    waiting = false;
    await user.click(within(notice).getByRole("button", { name: "Reload" }));
    await screen.findByTestId("markdown-source-toggle");
    expect(openEngineYDocSession).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("changed-outside-notice")).toBeNull();
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(false);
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
    let toggleSource: (() => void) | null = null;
    const sourceToggle = (toggle: (() => void) | null) => {
      toggleSource = toggle;
    };
    const user = userEvent.setup();

    const view = render(
      <FileInspector workspaceId="ws-1" path="a.md" registerSourceToggle={sourceToggle} />,
    );
    await screen.findByTestId("view-markdown");
    await toggleSourceOnce(() => toggleSource);
    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 1 }}
        registerSourceToggle={sourceToggle}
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

  it("resyncs WYSIWYG after the switch reread and preserves its pending edit", async () => {
    useAutoAdvancingFakeTimers();
    const firstBody = "# Old version\n\nOld paragraph.";
    const secondBody = "# New version\n\nReplacement paragraph.";
    const typedBody = "# Pending switch edit. Old version\n\nOld paragraph.\n";
    const freshBody = "# Fresh edit. New version\n\nReplacement paragraph.\n";
    const { bridgeMock } = makeEngineBridge(firstBody);
    let releaseSecondRead!: () => void;
    let reads = 0;
    bridgeMock.readWorkspaceText.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) {
        await new Promise<void>((resolve) => {
          releaseSecondRead = resolve;
        });
      }
      return {
        text: reads === 1 ? firstBody : secondBody,
        truncated: false,
        contentHash: TEST_CONTENT_HASH,
      };
    });
    bridgeMock.openEngineYDocSession.mockResolvedValue({
      available: false,
      initialUpdate: new Uint8Array(),
    });
    vi.stubGlobal("dohcDesktop", bridgeMock);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);
    const firstEditor = await screen.findByTestId("markdown-editor");
    expect(firstEditor.classList.contains("dohc-code-editor")).toBe(false);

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

    const pendingEditor = await screen.findByTestId("markdown-editor");
    expect(pendingEditor.classList.contains("dohc-code-editor")).toBe(false);
    await user.type(pendingEditor, "Pending switch edit. ");

    await advanceAutosaveDebounce();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    await act(async () => {
      releaseSecondRead();
      await Promise.resolve();
    });
    await screen.findByText("Replacement paragraph.");

    const copies = await screen.findAllByTestId("orphaned-draft-copy");
    await user.click(copies[copies.length - 1]!);
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(typedBody));
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    const resyncedEditor = screen.getByTestId("markdown-editor");
    expect(resyncedEditor).not.toBe(pendingEditor);
    await user.type(resyncedEditor, "Fresh edit. ");
    await waitFor(() =>
      expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        relativePath: "a.md",
        text: freshBody,
        expectedContentHash: TEST_CONTENT_HASH,
      }),
    );
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "a.md",
      text: typedBody,
      expectedContentHash: TEST_CONTENT_HASH,
    });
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

  // `writesBlocked()` stops the write, which is correct: a read-only view
  // must not be written. But once the armed 800ms timer has fired, the
  // indicator must not sit on "Saving…" over an edit that will never land.
  // That is the same lie as a doc reading "Saved" over a zero-byte file.
  // The edit is still lost when the view is torn down in this state.
  // Preserving the text needs eager serialization: a rearm re-serializes, and
  // the read-only window has already unmounted the editor, so it writes the
  // pre-edit body.

  it("writes nothing when a pending draft meets a not-in-version refusal on reopen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const { bridgeMock } = makeEngineBridge(DOC_MARKDOWN);
      let opens = 0;
      let refuse!: () => void;
      const refused = new Promise<{
        available: boolean;
        notInVersion?: boolean;
      }>((resolve) => {
        refuse = () => resolve({ available: false, notInVersion: true });
      });
      vi.stubGlobal("dohcDesktop", {
        ...bridgeMock,
        openEngineYDocSession: vi.fn(() => {
          opens += 1;
          // First open: not engine-backed, so the plain editor is legitimately
          // writable. The second (the version switch) is the refusal.
          return opens === 1 ? Promise.resolve({ available: false }) : refused;
        }),
      });

      const view = render(
        <FileInspector workspaceId="ws-1" path="a.md" refreshCauses={NO_REFRESH_CAUSES} />,
      );
      await screen.findByTestId("view-markdown");
      // Same draft, no pointer: this test's typed click reached prosemirror's
      // mousedown and threw after it passed, which failed the whole run with
      // every assertion green. See typeIntoSourceEditor.
      await typeIntoSourceEditor(`${DOC_MARKDOWN}phantom`);
      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

      view.rerender(
        <FileInspector
          workspaceId="ws-1"
          path="a.md"
          refreshCauses={{ ...NO_REFRESH_CAUSES, version: 1 }}
        />,
      );
      await act(async () => {
        refuse();
        await refused;
      });
      const notice = await screen.findByTestId("file-not-in-version");

      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
      // Route 2: the armed autosave must not write either, now that the
      // document is read-only. Past 800ms it would have, on a stale closure.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
      // The draft is not lost and not misreported: the reopen set it aside,
      // the store outlives the replaced view, and the refusal screen
      // itself offers the copy. "Discarded" would be false here — that line
      // is reserved for a draft that really went nowhere.
      //
      expect(
        screen.getByTestId("orphaned-draft-notice"),
        "refusal recovery: drop <OrphanedDraftNotices> from the not-in-version branch. The set-aside text survives in the store but the user has no way to reach it from this screen.",
      ).toBeTruthy();
      expect(screen.queryByTestId("file-not-in-version-discarded")).toBeNull();
      expect(notice.textContent).toContain("Switch to the version that has it.");
    } finally {
      vi.useRealTimers();
    }
  });
});
