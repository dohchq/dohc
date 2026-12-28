// @vitest-environment jsdom
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { deferred } from "../../testing/deferred";
import { SYNCED as BASE_SYNCED } from "../../testing/syncStatus";
import "../../testing/legendListMock";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { NoticeRow } from "../../ipc/bridgeContract";
import type { SentNotices } from "../shell/useSentNotices";
import type { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import type {
  CaptureFileHold,
  EngineYDocSaveStateEvent,
  OwnerLiveQuarantine,
  SyncStatusResult,
  VersionRoundMessage,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { AUTOMATION_NOT_HERE_NOTE, type NoticeTarget } from "../../notices/noticeTarget";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { onEditorMenuCommand } from "../editor/editorMenuCommands";
import { confirmExternalOpen } from "../ExternalLinkConfirm";
import { Overlay } from "../Overlay";
import { Menu } from "../ui/Menu";
import { LIVE_EDITING_PAUSED_REASON, LIVE_EDITS_WAITING_REASON } from "../readOnlyReasons";
import { useFileViewHost, type FileViewHost } from "../fileViewHost";
import { hasPendingEditorDrafts, registerPendingEditorDraft } from "../pendingEditorDrafts";
import { LazyCollectionPage } from "../shell/lazyViews";
import { reportTextSave } from "../shell/useDocumentSaveNotices";
import { openWorkLinkInDohc } from "../workLinkOpener";
import { topModalPanel } from "../modalFocus";
import { ChatMessageList } from "../workbench/chatMessages";
import { PendingSendsProvider, resetPendingSendsForTests } from "../workbench/pendingSends";
import { requestFileComment } from "../workbench/fileComments";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { resetMarkdownChangeMarksCacheForTests } from "../editor/useMarkdownChangeMarks";
import { CanvasRuntimeHost, type CanvasRuntimeHandle } from "./CanvasRuntimeHost";

// Opening a Collection in the file modal loads @dnd-kit/dom, which references
// ResizeObserver while its module evaluates. jsdom has neither observer, and
// the failed import empties the tree, so the stubs must exist before it runs
// (CollectionPage.test.tsx precedent).
await vi.hoisted(async () => {
  const { stubObservers } = await import("../layout.testSupport");
  stubObservers();
});

// The revision each render of the home file modal received.
const fileModalRevisions = vi.hoisted(() => [] as number[]);
// The automation or table each render of the home file modal was asked to show.
const fileModalFocus = vi.hoisted(() => [] as unknown[]);
// The file and section each render of the home file modal opened at.
const fileModalOpened = vi.hoisted(() => [] as { path: string; heading: unknown }[]);
vi.mock("./CanvasFileModal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./CanvasFileModal")>();
  return {
    CanvasFileModal: (props: ComponentProps<typeof actual.CanvasFileModal>) => {
      fileModalRevisions.push(props.revision);
      if (props.automationFocus) fileModalFocus.push(props.automationFocus);
      if (props.tableFocus) fileModalFocus.push(props.tableFocus);
      fileModalOpened.push({ path: props.path, heading: props.headingTarget });
      return <actual.CanvasFileModal {...props} />;
    },
  };
});

const WORKSPACE: WorkspaceSummary = {
  workspaceId: "ws-canvas-1",
  rootPath: "/tmp/home",
  kind: "personal",
  mode: "local-first",
  sync: "on",
};

const SYNCED: SyncStatusResult = { ...BASE_SYNCED, lastSyncedAtMs: 1_700_000_000_000 };

function setupBridge(overrides: Record<string, unknown> = {}) {
  let versionRound: ((message: VersionRoundMessage) => void) | null = null;
  let menuCommand: ((command: string) => void) | null = null;
  type ActivityEvent = { workspaceId?: string; paths?: string[]; pathSetChanged?: boolean };
  const activity = new Set<(event: ActivityEvent) => void>();
  const answerVersionRound = vi.fn(async () => undefined);
  const checkForUpdates = vi.fn(async () => ({
    status: "idle",
    message: "",
    canCheck: true,
  }));
  const getSyncStatus = vi.fn(async (): Promise<SyncStatusResult> => SYNCED);
  const listWorkspaceVersionConflicts = vi.fn(async () => ({
    conflicts: [],
    nextAfterConflictId: null,
  }));
  const listWorkspaceVersions = vi.fn(async () => ({
    versions: [],
    activeVersionId: "main",
  }));
  const named: Record<string, unknown> = {
    platform: "win32",
    getSyncStatus,
    onWorkspaceActivity: vi.fn((listener: (event: ActivityEvent) => void) => {
      activity.add(listener);
      return () => activity.delete(listener);
    }),
    onCloudSessionChanged: vi.fn(() => () => undefined),
    cloudStatus: vi.fn(async () => ({
      connected: true,
      settled: true,
      email: "me@example.com",
      serverUrl: "https://sync.example.com",
      relayUrl: "https://sync.example.com",
      workspaceSynced: true,
      workspaceSyncConnected: true,
      workspaceSecretState: "none",
    })),
    listShareProposals: vi.fn(async () => ({ proposals: [] })),
    listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
    listWorkspaceVersionConflicts,
    listWorkspaceVersions,
    onVersionRound: vi.fn((listener: (message: VersionRoundMessage) => void) => {
      versionRound = listener;
      return () => undefined;
    }),
    answerVersionRound,
    onMenuCommand: vi.fn((listener: (command: string) => void) => {
      menuCommand = listener;
      return () => undefined;
    }),
    getUpdateState: vi.fn(async () => ({ status: "idle", message: "", canCheck: true })),
    onUpdateState: vi.fn(() => () => undefined),
    checkForUpdates,
    onCaptureHolds: vi.fn(() => () => undefined),
    getCaptureRecoveryStatus: vi.fn(async () => ({ captureRecoveries: [], mergeRemovals: [] })),
    listKeptCopies: vi.fn(async () => ({ copies: [], more: false })),
    listPrivateDrafts: vi.fn(async () => ({ drafts: [] })),
    listAutomationHolds: vi.fn(async () => ({ holds: [] })),
    onAutomationHoldsChanged: vi.fn(() => () => undefined),
    listAutomationStops: vi.fn(async () => ({ stops: [] })),
    onAutomationStopsChanged: vi.fn(() => () => undefined),
    listLiveDraftRecovery: vi.fn(async () => []),
    onLiveDraftRecoveryChanged: vi.fn(() => () => undefined),
    listKeptTyping: vi.fn(async () => []),
    onKeptTypingChanged: vi.fn(() => () => undefined),
    readCrashReport: vi.fn(async () => ({ report: null, sendTo: null })),
    readScheduleHost: vi.fn(async () => ({ kind: "this-computer" })),
    readReportsNotice: vi.fn(async () => ({ usage: false, errors: false })),
    openWorkspaceManager: vi.fn(async () => undefined),
    ...overrides,
  };
  stubDesktopBridge(named);
  return {
    api: named,
    emitVersionRound: (message: VersionRoundMessage) => versionRound?.(message),
    emitMenuCommand: (command: string) => menuCommand?.(command),
    emitActivity: (paths: string[], event: Omit<ActivityEvent, "paths"> = {}) => {
      for (const listener of activity) {
        listener({ workspaceId: WORKSPACE.workspaceId, paths, ...event });
      }
    },
  };
}

function TestDesk(props: {
  runtime: CanvasRuntimeHandle;
  openCanvasSettings: () => void;
  openAgentSettings?: (agentId?: string) => void;
  showAppAccess?: (appRoot: string, versionId?: string) => void;
  showPublish?: (appRoot: string) => void;
  closeSheets?: () => void;
  openChat?: (target: { channelId?: string | null; threadId?: string; messageId?: string }) => void;
  openSearch?: () => void;
  closeTop?: () => boolean;
  openCanvasNumber?: (number: number) => void;
  openThreadWidget?: (target: { canvas: string; link: string }) => string | null;
  children?: ReactNode;
}) {
  const { runtime, openCanvasSettings, closeSheets, openChat } = props;
  const { registerDesk } = runtime;
  const desk = useRef(props);
  desk.current = props;
  useEffect(() => {
    registerDesk({
      files: [],
      hasActiveCanvas: false,
      refreshFiles: vi.fn(),
      openCanvasSettings,
      openAgentSettings: (agentId) => desk.current.openAgentSettings?.(agentId),
      showAppAccess: (...app) => desk.current.showAppAccess?.(...app),
      showPublish: (appRoot) => desk.current.showPublish?.(appRoot),
      openCanvasHistory: vi.fn(),
      placeFileOnCanvas: vi.fn(),
      importFiles: vi.fn(),
      openSearch: () => desk.current.openSearch?.(),
      closeTop: () => desk.current.closeTop?.() ?? false,
      openCanvasNumber: (number) => desk.current.openCanvasNumber?.(number),
      closeSheets,
      openChat,
      openThreadWidget: (target) => desk.current.openThreadWidget?.(target) ?? null,
    });
    return () => registerDesk(null);
  }, [registerDesk, openCanvasSettings, closeSheets, openChat]);
  return (
    <div data-testid="canvas-body">
      {props.children}
      {runtime.statusBar}
      <button type="button" data-testid="trigger-rebuild" onClick={runtime.openRebuildEngineStore}>
        Rebuild
      </button>
      <button
        type="button"
        data-testid="trigger-collection-target"
        onClick={() => runtime.openNoticeTarget({ to: "collection", path: "tasks" })}
      >
        Collection target
      </button>
    </div>
  );
}

function renderHost(...args: Parameters<typeof hostElement>) {
  return render(hostElement(...args));
}

function renderCommentHost(onRuntime: (runtime: CanvasRuntimeHandle) => void) {
  render(
    <PendingSendsProvider workspaceId={WORKSPACE.workspaceId}>
      {hostElement(vi.fn(), { onRuntime })}
    </PendingSendsProvider>,
  );
}

function hostElement(
  openCanvasSettings = vi.fn(),
  options?: {
    workspace?: WorkspaceSummary;
    workspaces?: WorkspaceSummary[];
    ready?: boolean;
    statusReady?: boolean;
    onEngineStoreRebuilt?: () => void;
    onSwitchWorkspace?: (workspace: WorkspaceSummary, target?: unknown) => void;
    closeSheets?: () => void;
    openAgentSettings?: (agentId?: string) => void;
    showAppAccess?: (appRoot: string, versionId?: string) => void;
    showPublish?: (appRoot: string) => void;
    sentNotices?: SentNotices;
    openChat?: (target: {
      channelId?: string | null;
      threadId?: string;
      messageId?: string;
    }) => void;
    openSearch?: () => void;
    closeTop?: () => boolean;
    openCanvasNumber?: (number: number) => void;
    openThreadWidget?: (target: { canvas: string; link: string }) => string | null;
    desk?: ReactNode;
    onRuntime?: (runtime: CanvasRuntimeHandle) => void;
  },
) {
  const accountDeletion = {
    start: vi.fn(),
    reviewing: () => false,
    attach: () => () => undefined,
  };
  const workspace = options?.workspace ?? WORKSPACE;
  return (
    <WorkspaceSessionProvider workspaceId={workspace.workspaceId}>
      <CanvasRuntimeHost
        workspace={workspace}
        workspaces={
          options?.workspaces ?? [
            workspace,
            {
              workspaceId: "ws-canvas-2",
              rootPath: "/tmp/other",
              kind: "personal",
              mode: "local-first",
            },
          ]
        }
        settings={{ settings: DEFAULT_USER_SETTINGS, source: "default" }}
        accountDeletion={accountDeletion}
        sentNotices={options?.sentNotices}
        refreshWorkspaceRegistry={async () => options?.workspaces ?? [WORKSPACE]}
        onSwitchWorkspace={options?.onSwitchWorkspace ?? vi.fn()}
        ready={options?.ready ?? true}
        statusReady={options?.statusReady}
        onEngineStoreRebuilt={options?.onEngineStoreRebuilt}
      >
        {(runtime) => {
          options?.onRuntime?.(runtime);
          return (
            <TestDesk
              runtime={runtime}
              openCanvasSettings={openCanvasSettings}
              closeSheets={options?.closeSheets}
              openAgentSettings={options?.openAgentSettings}
              showAppAccess={options?.showAppAccess}
              showPublish={options?.showPublish}
              openChat={options?.openChat}
              openSearch={options?.openSearch}
              closeTop={options?.closeTop}
              openCanvasNumber={options?.openCanvasNumber}
              openThreadWidget={options?.openThreadWidget}
            >
              {options?.desk}
            </TestDesk>
          );
        }}
      </CanvasRuntimeHost>
    </WorkspaceSessionProvider>
  );
}

// A page the home file modal can open as a live document. `saved` reports the
// engine's save state as saved here.
const quarantine = (row: Partial<OwnerLiveQuarantine> = {}): OwnerLiveQuarantine => ({
  objectId: "object-1",
  path: "notes.md",
  reason: "refused",
  storedOn: "this-computer",
  incident: "incident-1",
  recovery: "paused",
  ...row,
});

const declined = (path: string, objectId: string) => ({
  path,
  objectId,
  versionId: "main",
  lineagePruned: false,
  headBlobSha256: "a".repeat(64),
  constraint: "max_lineage_bytes",
  limitBytes: 1_000,
  observedBytes: 2_000,
});

const RECOVERY_COPY = {
  copyPath: "notes (kept edits).md",
  packagePath: ".dohc/local/kept/notes.dohc-kept",
  notInNote: 0,
  storedOn: "this-computer" as const,
  keptEdits: "ended" as const,
};

const commentMessage = (
  id: string,
  threadId: string,
  body: string,
  authorDisplayName = "Someone",
) => ({
  id,
  threadId,
  presentation: { group: "human", hue: null, self: false },
  authorKind: "human",
  authorDisplayName,
  body,
  createdAtMs: 1,
});

function recordScrolls(record: (element: Element) => void) {
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value(this: Element) {
      record(this);
    },
  });
  onTestFinished(() => {
    if (original) Object.defineProperty(Element.prototype, "scrollIntoView", original);
    else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
}

function pageBridge(text: string) {
  const saveStates = new Set<(event: EngineYDocSaveStateEvent) => void>();
  let sessionId = "";
  return {
    overrides: {
      readWorkspaceText: vi.fn(async () => ({
        text,
        truncated: false,
        contentHash: "a".repeat(64),
      })),
      openEngineYDocSession: vi.fn(async (payload: { sessionId: string }) => {
        sessionId = payload.sessionId;
        return {
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc("# Notes\n\nPlan.\n")),
          lineageGeneration: 1,
        };
      }),
      applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true })),
      closeEngineYDocSession: vi.fn(async () => undefined),
      onEngineYDocSaveState: vi.fn((listener: (event: EngineYDocSaveStateEvent) => void) => {
        saveStates.add(listener);
        return () => saveStates.delete(listener);
      }),
    },
    saved: () => {
      for (const listener of saveStates)
        listener({
          sessionId,
          workspaceId: WORKSPACE.workspaceId,
          path: "notes.md",
          state: { kind: "saved-here" },
          seq: 1,
        });
    },
  };
}

// What each Notice target kind does on the canvas: it opens a surface or a
// desk step, says why it cannot, or both. A new kind fails to compile here
// until the canvas decides.
type CanvasOpens =
  | { surface: string; shows?: string; query?: string }
  | {
      desk: "openChat" | "openAgentSettings" | "openCanvasSettings" | "openThreadWidget";
      with: unknown;
    };
const CANVAS_TARGETS: {
  [K in NoticeTarget["to"]]: {
    target: Extract<NoticeTarget, { to: K }>;
    opens?: CanvasOpens;
    says?: string;
  };
} = {
  file: {
    target: { to: "file", path: "Notes/plan.md" },
    opens: { surface: "canvas-file-modal", shows: "Notes/plan.md" },
  },
  folder: {
    target: { to: "folder", path: "shared-with-me/grace" },
    opens: { surface: "canvas-home-files-modal", query: "shared-with-me/grace" },
  },
  chat: {
    target: { to: "chat", channel: "chan-1", thread: "thread-1", message: "msg-1" },
    opens: {
      desk: "openChat",
      with: { channelId: "chan-1", threadId: "thread-1", messageId: "msg-1" },
    },
  },
  "chat-channel": {
    target: { to: "chat-channel", channel: "chan-1" },
    opens: { desk: "openChat", with: { channelId: "chan-1" } },
  },
  "thread-widget": {
    target: { to: "thread-widget", canvas: "canvas-1", link: "link-1" },
    opens: { desk: "openThreadWidget", with: expect.objectContaining({ link: "link-1" }) },
  },
  collection: {
    target: { to: "collection", path: "tasks" },
    opens: { surface: "canvas-file-modal", shows: "tasks/collection.yaml" },
  },
  automation: {
    target: { to: "automation", automation: "nightly", collectionPath: "tasks" },
    opens: { surface: "canvas-file-modal", shows: "tasks/collection.yaml" },
  },
  "automation-controls": {
    target: {
      to: "automation-controls",
      automation: "nightly",
      sharedFile: "tasks/automations.yaml",
    },
    opens: { surface: "canvas-file-modal", shows: "tasks/automations.yaml" },
    says: "dohc cannot open automation controls from the canvas yet; opened its file instead.",
  },
  "share-changes": {
    target: { to: "share-changes", proposalId: "proposal-1" },
    opens: { surface: "proposal-review-dialog" },
  },
  "sharing-declined": {
    target: { to: "sharing-declined", versionId: "main", objectId: "object-1" },
    opens: { surface: "canvas-file-modal", shows: "Plans/large.md" },
  },
  history: { target: { to: "history" }, opens: { surface: "canvas-home-history-modal" } },
  "history-change": {
    target: { to: "history-change", moment: "moment-1", path: "Notes/plan.md" },
    opens: { surface: "canvas-home-history-modal" },
  },
  conflicts: { target: { to: "conflicts" }, opens: { surface: "conflict-review-dialog" } },
  "sync-settings": { target: { to: "sync-settings" }, opens: { surface: "canvas-sync-sheet" } },
  "server-connection": {
    target: { to: "server-connection" },
    opens: { surface: "canvas-sync-sheet" },
  },
  "privacy-settings": {
    target: { to: "privacy-settings" },
    opens: { surface: "first-run-privacy-dialog" },
  },
  "agents-settings": {
    target: { to: "agents-settings", agent: "agent-7" },
    opens: { desk: "openAgentSettings", with: "agent-7" },
  },
  "automations-settings": {
    target: { to: "automations-settings" },
    opens: { desk: "openCanvasSettings", with: "automations" },
  },
};

// Forms the editor can't keep as written, so the page opens as a lossy note.
const LOSSY_NOTES = [
  "# Notes",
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

// A page an agent just changed, with the History moment that says so.
function agentChangeBridge() {
  const page = pageBridge("# Notes\n\nPlan.\n");
  const moment = {
    id: "m-1",
    versionId: "main",
    path: "notes.md",
    recordedAtMs: Date.now() - 60_000,
    operation: "write",
    origin: "api",
    momentOrder: 10,
    authors: [{ kind: "agent", agentId: "agent-1", agentName: "Claude" }],
    authorPresentations: [{ group: "agent:1", hue: null, self: false }],
    agentAuthorName: "Claude",
  };
  return {
    ...page.overrides,
    openEngineYDocSession: vi.fn(async (payload: { sessionId: string }) => ({
      ...(await page.overrides.openEngineYDocSession(payload)),
      objectId: "object-1",
    })),
    listEngineMoments: vi.fn(async () => ({ moments: [moment] })),
    readEngineMoment: vi.fn(async () => ({
      moment: { ...moment, beforeText: "# Notes\n\nDraft.\n", afterText: "# Notes\n\nPlan.\n" },
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetMarkdownChangeMarksCacheForTests();
  fileModalRevisions.length = 0;
});

afterEach(() => {
  cleanup();
  resetPendingSendsForTests();
  vi.unstubAllGlobals();
});

describe("CanvasRuntimeHost", () => {
  it("saves a chat agent's color for the active home", async () => {
    const setAgentColor = vi.fn().mockResolvedValue({});
    setupBridge({ setAgentColor });
    renderHost(undefined, {
      desk: (
        <ChatMessageList
          testIdPrefix="room"
          emptyLabel={undefined}
          loading={false}
          messages={[
            {
              id: "m1",
              threadId: "room",
              authorKind: "agent",
              authorDisplayName: "Nova",
              authorOwnerDisplayName: "Rei",
              body: "Done",
              createdAtMs: 1,
              presentation: { group: "agent:17", hue: null, self: false },
            },
          ]}
        />
      ),
    });
    const trigger = screen.getByRole("button", { name: "Color for Nova" });
    const badge = within(trigger).getByTestId("room-agent-badge");
    fireEvent.mouseOver(badge);
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toContain("Rei");
    fireEvent.click(badge);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // jsdom still considers manual popovers hidden after showPopover.
    const picker = screen.getByTestId("agent-color-popover");
    fireEvent.click(within(picker).getByRole("radio", { name: "Teal", hidden: true }));
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-describedby")).toBe(
      screen.getByRole("tooltip", { hidden: true }).id,
    );
    expect(trigger.querySelector("[tabindex]")).toBeNull();
    expect(setAgentColor).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      group: "agent:17",
      hue: "teal",
    });
    await act(async () => {});
  });

  it("answers version rounds ready when edits settle and refuses when an open draft cannot settle", async () => {
    const { api, emitVersionRound } = setupBridge();
    renderHost();

    await act(async () => {
      emitVersionRound({ kind: "begin", roundId: 1, workspaceId: WORKSPACE.workspaceId });
    });
    await waitFor(() =>
      expect(api.answerVersionRound).toHaveBeenCalledWith({ roundId: 1, ready: true }),
    );
    await act(async () => {
      emitVersionRound({ kind: "end", roundId: 1, changed: true, activeVersionId: "main" });
    });

    let dirty = true;
    const unregister = registerPendingEditorDraft(
      () => dirty,
      async () => {
        throw new Error("disk full");
      },
      () => undefined,
    );
    try {
      await act(async () => {
        emitVersionRound({ kind: "begin", roundId: 2, workspaceId: WORKSPACE.workspaceId });
      });
      await waitFor(() =>
        expect(api.answerVersionRound).toHaveBeenCalledWith({
          roundId: 2,
          ready: false,
          reason: expect.stringContaining("could not be saved"),
        }),
      );
    } finally {
      dirty = false;
      unregister();
    }
    expect(hasPendingEditorDrafts()).toBe(false);
  });

  it("keeps the version when a file's save failed, although a recovery copy holds the text", async () => {
    const switchWorkspaceVersion = vi.fn(async () => ({ activeVersionId: "main" }));
    const { api, emitVersionRound } = setupBridge({
      switchWorkspaceVersion,
      listWorkspaceVersions: vi.fn(async () => ({
        versions: [{ id: "draft", name: "Cheaper trip", kind: "named", createdAtMs: 1 }],
        activeVersionId: "draft",
      })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(runtime?.openVersion?.name).toBe("Cheaper trip"));
    // As a text file's autosave does: a failed save for an exit leaves its text in recovery.
    let pending = true;
    let fails = true;
    const unregister = registerPendingEditorDraft(
      () => pending,
      async (options) => {
        if (fails && options?.captureOnFailure) pending = false;
        if (fails) throw new Error("disk full");
        pending = false;
      },
      () => undefined,
      () => ({ workspaceId: WORKSPACE.workspaceId, path: "list.csv" }),
      () => !fails && !pending,
    );
    try {
      await act(async () => runtime!.openVersion!.backToMain());
      await waitFor(() => expect(runtime!.openVersion!.switching).toBe(false));
      expect(switchWorkspaceVersion).not.toHaveBeenCalled();
      expect(runtime!.versionChanging).toBe(false);
      expect(pending).toBe(true);
      const begin = async (roundId: number) =>
        act(async () => {
          emitVersionRound({ kind: "begin", roundId, workspaceId: WORKSPACE.workspaceId });
        });
      await begin(7);
      await waitFor(() =>
        expect(api.answerVersionRound).toHaveBeenCalledWith({
          roundId: 7,
          ready: false,
          reason: expect.stringContaining("could not be saved"),
        }),
      );
      fails = false;
      await begin(8);
      await waitFor(() =>
        expect(api.answerVersionRound).toHaveBeenCalledWith({ roundId: 8, ready: true }),
      );
      // An agent's change is under way, so Back to Main waits for it.
      expect(runtime!.openVersion!.switching).toBe(true);
      expect(runtime!.versionChanging).toBe(true);
      await act(async () => {
        emitVersionRound({ kind: "end", roundId: 8, changed: false });
      });
      expect(runtime!.openVersion!.switching).toBe(false);
      expect(runtime!.versionChanging).toBe(false);
    } finally {
      pending = false;
      unregister();
    }
  });

  it("wires app menu commands for Settings and Check for updates", async () => {
    const { api, emitMenuCommand } = setupBridge();
    const openCanvasSettings = vi.fn();
    renderHost(openCanvasSettings);

    act(() => emitMenuCommand("settings"));
    expect(openCanvasSettings).toHaveBeenCalledTimes(1);

    act(() => emitMenuCommand("check-updates"));
    await waitFor(() => expect(api.checkForUpdates).toHaveBeenCalledTimes(1));
  });

  it("offers each waiting merge in a toast, then keeps it in Notices until it ends", async () => {
    const waiting = (reviewId: string, name: string) => ({
      ...{ reviewId, name, files: 1, askedAtMs: 1 },
    });
    let reviews = [
      waiting("7c1e0f0a-3a52-4a44-9a0a-0d2c5f6b7e81", "Night train"),
      waiting("0b0ff7f1-6df5-4a0b-8f2f-5b7f2a4c9d10", "\u202EPicnic"),
    ];
    let changed = (_event: { workspaceId: string }) => {};
    const file = { path: "plan.md", change: "edited", together: 0 };
    const review = { workspace: "Trip", workspaceFolder: "/t", folder: "/c", files: [file] };
    setupBridge({
      listPrivateCopyReviews: vi.fn(async () => ({ reviews })),
      onPrivateCopyReviewsChanged: (listener: typeof changed) => {
        changed = listener;
        return () => undefined;
      },
      readPrivateCopyReview: vi.fn(async ({ reviewId }: { reviewId: string }) => ({
        ...{ ...review, unlisted: [], notMerged: [], notMergedTotal: 0 },
        name: reviews.find((asked) => asked.reviewId === reviewId)!.name,
      })),
    });
    renderHost(vi.fn(), {});
    const toasts = await screen.findAllByTestId("private-copy-toast");
    expect(toasts.map((toast) => toast.querySelector("span")!.textContent)).toEqual([
      "“Night train” is ready to merge. 1 file waits for your answer.",
      "“\uFFFDPicnic” is ready to merge. 1 file waits for your answer.",
    ]);
    // Nothing opens over someone's work until they ask for it.
    expect(screen.queryByTestId("private-copy-review")).toBeNull();
    fireEvent.click(within(toasts[1]!).getByRole("button", { name: "Close" }));
    fireEvent.click(within(toasts[0]!).getByRole("button", { name: "Review" }));
    await screen.findByRole("heading", { name: "Merge “Night train” into Trip?" });
    expect(screen.queryByTestId("private-copy-toast")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Finish later" }));
    await waitFor(() => expect(screen.queryByTestId("private-copy-review")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /Notices/u }));
    const row = await screen.findByTestId(`notice-private-copy-${reviews[1]!.reviewId}`);
    fireEvent.click(within(row).getByRole("button", { name: "Review" }));
    await screen.findByTestId("private-copy-review");
    reviews = reviews.slice(0, 1);
    await act(async () => changed({ workspaceId: WORKSPACE.workspaceId }));
    await waitFor(() => expect(screen.queryByTestId("private-copy-review")).toBeNull());

    // Coming back to the workspace shows its row, not the toast again.
    cleanup();
    renderHost(vi.fn(), {});
    fireEvent.click(await screen.findByRole("button", { name: /Notices/u }));
    await screen.findByTestId(`notice-private-copy-${reviews[0]!.reviewId}`);
    expect(screen.queryByTestId("private-copy-toast")).toBeNull();
  });

  it("asks about an action that needs a person's yes, and runs it from the toast", async () => {
    const request = {
      ...{ requestId: "3f1b7a52-6c1e-4a0e-8b62-0f4c1f0f9d21", action: "Close month" },
      ...{ operation: "closeMonth", datasetPath: "orders/dataset.json" },
      ...{ collection: "Orders", askedBy: "Codex", input: '{ "month": "2026-11" }', askedAtMs: 1 },
    };
    const settleActionRequest = vi.fn(async () => ({ refused: null }));
    setupBridge({
      listActionRequests: vi.fn(async () => ({ requests: [request] })),
      onActionRequestsChanged: () => () => undefined,
      settleActionRequest,
    });
    renderHost(vi.fn(), {});
    const toast = await screen.findByTestId("action-request-toast");
    expect(toast.querySelector("span")!.textContent).toBe(
      "“Close month” needs your yes. Codex asked to run it in Orders.",
    );
    fireEvent.click(within(toast).getByRole("button", { name: "Review" }));
    await screen.findByRole("heading", { name: "Run “Close month” in Orders?" });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.queryByTestId("action-request")).toBeNull());
    expect(settleActionRequest).toHaveBeenCalledExactlyOnceWith({
      ...{ workspaceId: WORKSPACE.workspaceId, requestId: request.requestId, decision: "run" },
    });
  });

  it("renders WorkspaceFolderMissingCover at z-20, isolates inert canvas, closes desk sheets, and keeps open-workspace working", async () => {
    const pickWorkspaceRoot = vi.fn(async () => null);
    const closeSheets = vi.fn();
    const { api, emitMenuCommand } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        workspaceFolderMissing: true,
      })),
      pickWorkspaceRoot,
    });
    renderHost(vi.fn(), { closeSheets });

    const cover = await screen.findByTestId("workspace-folder-missing");
    expect(cover.className).toContain("z-20");
    const inertWrapper = screen.getByTestId("canvas-body").parentElement;
    expect(inertWrapper?.hasAttribute("inert")).toBe(true);
    expect(inertWrapper?.className).toContain("isolate");
    await waitFor(() => expect(closeSheets).toHaveBeenCalled());
    const notices = screen.getByTestId("workspace-notices");
    expect(notices.closest("[inert]")).toBeNull();
    act(() => emitMenuCommand("open-workspace"));
    await waitFor(() => expect(pickWorkspaceRoot).toHaveBeenCalledTimes(1));
    fireEvent.click(within(cover).getByRole("button", { name: "Open another workspace" }));
    await waitFor(() => expect(api.openWorkspaceManager).toHaveBeenCalledTimes(1));
  });

  it("offers an update check and another workspace when a newer build migrated the store", async () => {
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        historyCaptureFailed: true,
        engineStoreRefused: "migrated-by-newer-build",
      })),
      checkForUpdates: vi.fn(async () => ({
        checked: true,
        state: { status: "available", message: "Update available", version: "2.0.0" },
      })),
    });
    renderHost();
    const cover = within(
      await screen.findByRole("dialog", { name: "Update required to open workspace" }),
    );
    fireEvent.click(await cover.findByRole("button", { name: "Check for updates" }));
    await cover.findByRole("button", { name: "Update" });
    expect(api.checkForUpdates).toHaveBeenCalledTimes(1);
    fireEvent.click(cover.getByRole("button", { name: "Open another workspace" }));
    expect(api.openWorkspaceManager).toHaveBeenCalledTimes(1);
  });

  it("covers a workspace whose folder dohc can't open, and lifts the cover once it opens", async () => {
    let unreadable = true;
    const { api, emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> =>
        unreadable ? { ...SYNCED, workspaceFolderUnreadable: true } : SYNCED,
      ),
    });
    renderHost();

    const cover = await screen.findByTestId("workspace-folder-unreadable");
    expect(cover.textContent).toContain("dohc can't read this workspace's folder");
    expect(cover.textContent).toContain("Give dohc access to this folder");
    // Try again checks again; a reload would reopen a folder dohc can't read.
    const asked = (api.getSyncStatus as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(within(cover).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect((api.getSyncStatus as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(
        asked,
      ),
    );
    expect(screen.getByTestId("workspace-folder-unreadable")).toBeTruthy();
    expect(screen.getByTestId("canvas-body").parentElement?.hasAttribute("inert")).toBe(true);

    unreadable = false;
    act(() => emitActivity([]));
    await waitFor(() => expect(screen.queryByTestId("workspace-folder-unreadable")).toBeNull());
    expect(screen.getByTestId("canvas-body").parentElement?.hasAttribute("inert")).toBe(false);
  });

  it("loads sync status when ready transitions false -> true and supports engine-store rebuild when statusReady is true", async () => {
    const rebuildEngineStore = vi.fn(async () => ({ outcome: "moved" as const }));
    const onEngineStoreRebuilt = vi.fn();
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        historyCaptureFailed: true,
        engineStoreRefused: "foreign-database",
      })),
      rebuildEngineStore,
    });
    const openSettings = vi.fn();
    const view = renderHost(openSettings, {
      ready: false,
      statusReady: false,
      onEngineStoreRebuilt,
    });
    expect(api.getSyncStatus).not.toHaveBeenCalled();

    view.rerender(
      hostElement(openSettings, {
        ready: false,
        statusReady: true,
        onEngineStoreRebuilt,
        workspaces: [WORKSPACE],
      }),
    );

    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("trigger-rebuild"));
    const dialog = await screen.findByTestId("engine-rebuild-dialog");
    expect(dialog.textContent).toContain("Move the old data store aside and rebuild?");

    fireEvent.click(screen.getByTestId("engine-rebuild-confirm"));
    await waitFor(() =>
      expect(rebuildEngineStore).toHaveBeenCalledWith({ workspaceId: WORKSPACE.workspaceId }),
    );
    await waitFor(() => expect(onEngineStoreRebuilt).toHaveBeenCalledTimes(1));
  });

  it("installs the work-link opener and routes resolved links to the canvas desk or target workspace", async () => {
    const openChat = vi.fn();
    const onSwitchWorkspace = vi.fn();
    setupBridge({
      resolveWorkLink: vi
        .fn()
        .mockResolvedValueOnce({
          workspaceId: WORKSPACE.workspaceId,
          channelId: "chan-1",
          threadId: "thread-1",
          messageId: "msg-1",
        })
        .mockResolvedValueOnce({
          workspaceId: "ws-canvas-2",
          channelId: "chan-2",
          threadId: "thread-2",
          messageId: "msg-2",
        }),
    });
    renderHost(vi.fn(), { openChat, onSwitchWorkspace });

    const handledLocal = await openWorkLinkInDohc(`https://dohc.example/l/${"a".repeat(43)}`);
    expect(handledLocal).toBe(true);
    expect(openChat).toHaveBeenCalledWith({
      channelId: "chan-1",
      threadId: "thread-1",
      messageId: "msg-1",
    });

    const handledOther = await openWorkLinkInDohc(`https://dohc.example/l/${"b".repeat(43)}`);
    expect(handledOther).toBe(true);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-canvas-2" }),
      { to: "chat", channel: "chan-2", thread: "thread-2", message: "msg-2" },
    );
  });

  it("does not close the macOS window on close-tab while engine-store rebuild is moving", async () => {
    let resolveMove!: (value: { outcome: "moved" }) => void;
    const closeThisWindow = vi.fn(async () => undefined);
    const { api, emitMenuCommand } = setupBridge({
      platform: "darwin",
      closeThisWindow,
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        historyCaptureFailed: true,
        engineStoreRefused: "foreign-database",
      })),
      rebuildEngineStore: vi.fn(
        () =>
          new Promise<{ outcome: "moved" }>((resolve) => {
            resolveMove = resolve;
          }),
      ),
    });
    renderHost();
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    await screen.findByTestId("sync-status");
    fireEvent.click(screen.getByTestId("trigger-rebuild"));
    await screen.findByTestId("engine-rebuild-dialog");
    fireEvent.click(screen.getByTestId("engine-rebuild-confirm"));

    act(() => emitMenuCommand("close-tab"));
    expect(closeThisWindow).not.toHaveBeenCalled();
    expect(screen.getByTestId("engine-rebuild-dialog")).toBeTruthy();

    await act(async () => {
      resolveMove({ outcome: "moved" });
    });
  });

  it("hands a canvas's number pressed in a visual frame to the canvases", () => {
    const { emitMenuCommand } = setupBridge();
    const openCanvasNumber = vi.fn();
    renderHost(vi.fn(), { openCanvasNumber });
    act(() => emitMenuCommand("canvas-3"));
    expect(openCanvasNumber.mock.calls).toEqual([[3]]);
  });

  it("closes the canvas panel on top on macOS Close, and the window only when none is open", async () => {
    const closeThisWindow = vi.fn(async () => undefined);
    const { emitMenuCommand } = setupBridge({ platform: "darwin", closeThisWindow });
    let expanded = true;
    const closeTop = vi.fn(() => {
      const was = expanded;
      expanded = false;
      return was;
    });
    // Settings, then Privacy opened over it.
    function Panels() {
      const [settings, setSettings] = useState(true);
      const [privacy, setPrivacy] = useState(false);
      useEffect(() => setPrivacy(true), []);
      return (
        <>
          {settings && (
            <Overlay onClose={() => setSettings(false)}>
              <p>Settings</p>
            </Overlay>
          )}
          {privacy && (
            <Overlay onClose={() => setPrivacy(false)}>
              <p>Privacy</p>
            </Overlay>
          )}
        </>
      );
    }
    renderHost(vi.fn(), { closeTop, desk: <Panels /> });
    await screen.findByText("Privacy");

    act(() => emitMenuCommand("close-tab"));
    expect(screen.queryByText("Privacy")).toBeNull();
    expect(screen.getByText("Settings")).toBeTruthy();
    act(() => emitMenuCommand("close-tab"));
    expect(screen.queryByText("Settings")).toBeNull();
    expect(closeTop).not.toHaveBeenCalled();
    act(() => emitMenuCommand("close-tab"));
    expect(closeTop).toHaveBeenCalledTimes(1);
    expect(closeThisWindow).not.toHaveBeenCalled();

    act(() => emitMenuCommand("close-tab"));
    expect(closeThisWindow).toHaveBeenCalledTimes(1);
  });

  it("closes an open canvas menu on macOS Close before the panel under it", async () => {
    const closeThisWindow = vi.fn(async () => undefined);
    const { emitMenuCommand } = setupBridge({ platform: "darwin", closeThisWindow });
    function TabMenu() {
      const [open, setOpen] = useState(true);
      return (
        <Overlay onClose={() => undefined}>
          <p>Library</p>
          {open && (
            <Menu
              label="Shop"
              open
              at={{ x: 10, y: 10 }}
              onOpenChange={setOpen}
              items={[{ id: "rename", label: "Rename", onSelect: () => undefined }]}
            />
          )}
        </Overlay>
      );
    }
    renderHost(vi.fn(), { desk: <TabMenu /> });
    await screen.findByRole("menu");

    act(() => emitMenuCommand("close-tab"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByText("Library")).toBeTruthy();
    expect(closeThisWindow).not.toHaveBeenCalled();
  });

  it("closes a confirmation over a dialog before the dialog on macOS Close", async () => {
    const closeThisWindow = vi.fn(async () => undefined);
    const { emitMenuCommand } = setupBridge({
      platform: "darwin",
      closeThisWindow,
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        state: "conflict",
        conflictCount: 1,
      })),
      getWorkspaceSettings: vi.fn(async () => ({
        settings: { privacy: { confirmExternalLinks: true } },
        source: "default",
      })),
    });
    renderHost();
    const syncStatus = await screen.findByTestId("sync-status");
    await waitFor(() => expect(syncStatus.dataset.state).toBe("conflict"));
    fireEvent.click(syncStatus.querySelector("button")!);
    await screen.findByTestId("conflict-review-dialog");
    let allowed: boolean | undefined;
    const pending = confirmExternalOpen("https://example.org").then((value) => {
      allowed = value;
    });
    await screen.findByTestId("external-link-confirm");

    act(() => emitMenuCommand("close-tab"));
    expect(screen.getByTestId("conflict-review-dialog")).toBeTruthy();
    expect(screen.queryByTestId("external-link-confirm")).toBeNull();
    await pending;
    expect(allowed).toBe(false);
    act(() => emitMenuCommand("close-tab"));
    expect(screen.queryByTestId("conflict-review-dialog")).toBeNull();
    expect(closeThisWindow).not.toHaveBeenCalled();
  });

  it("hands Edit > Find to the focused editor, and opens canvas Search when none has focus", async () => {
    const { emitMenuCommand } = setupBridge({ platform: "darwin" });
    const openSearch = vi.fn();
    const ran: string[] = [];
    function Editor() {
      const scope = useRef<HTMLDivElement>(null);
      useEffect(() => onEditorMenuCommand(scope.current!, (command) => ran.push(command)), []);
      return (
        <div ref={scope}>
          <textarea aria-label="Note" />
        </div>
      );
    }
    renderHost(vi.fn(), { openSearch, desk: <Editor /> });
    const note = await screen.findByLabelText("Note");

    act(() => emitMenuCommand("editor-find"));
    expect(openSearch).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);

    note.focus();
    act(() => emitMenuCommand("editor-replace"));
    expect(ran).toEqual(["editor-replace"]);
    expect(openSearch).toHaveBeenCalledTimes(1);
  });

  it("clears a Collection read Notice when Try again in the file window succeeds", async () => {
    // Load the real view before timing the failed read and its recovery.
    await LazyCollectionPage.preload();
    const getCollection = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue({
        schema: {
          name: "Tasks",
          description: null,
          fields: [{ name: "title", type: "text" }],
          views: [],
        },
        objectId: "tasks",
        reasons: [],
      });
    setupBridge({ getCollection });
    renderHost();
    const notices = await screen.findByTestId("notice-center-toggle");
    const before = notices.getAttribute("aria-label");
    fireEvent.click(screen.getByTestId("trigger-collection-target"));
    const error = await screen.findByTestId("collection-error", {}, { timeout: 5000 });
    await waitFor(() => expect(notices.getAttribute("aria-label")).not.toBe(before));
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("collection-error")).toBeNull());
    expect(getCollection).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(notices.getAttribute("aria-label")).toBe(before));
  });

  it("signs a home that syncs back in to its own server, with no address to type", async () => {
    const cloudLoginStart = vi.fn(async () => ({
      userCode: "ABCD",
      verificationUri: "https://dohc.example.test/device",
      attempt: 1,
    }));
    const cloudStatus = vi.fn(async () => ({
      connected: false,
      settled: true,
      workspaceSynced: true,
      workspaceSyncOwned: true,
      workspaceServerUrl: "https://dohc.example.test",
    }));
    setupBridge({ cloudStatus, cloudLoginStart, openExternalUrl: vi.fn(async () => undefined) });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(cloudStatus).toHaveBeenCalled());
    await act(async () => {});
    // Publish names this server while nobody is signed in.
    expect(runtime!.accessContext.server).toBe("https://dohc.example.test");
    // Opening the Notice only shows the connection.
    act(() => runtime!.openNoticeTarget({ to: "server-connection" }));
    await screen.findByTestId("settings-workspace-server");
    expect(cloudLoginStart).not.toHaveBeenCalled();
    act(() => runtime!.accessContext.connect());
    expect((await screen.findByTestId("cloud-user-code")).textContent).toBe("ABCD");
    expect(cloudLoginStart).toHaveBeenCalledWith({ serverUrl: "https://dohc.example.test" });
    expect(screen.queryByTestId("cloud-server-url")).toBeNull();
  });

  it("signs in for shares sent to you without syncing this home", async () => {
    const cloudEnableSync = vi.fn(async () => undefined);
    const cloudStatus = vi.fn(async () => ({ connected: false, settled: true }));
    setupBridge({ cloudStatus, cloudEnableSync });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(cloudStatus).toHaveBeenCalled());
    await act(async () => {});
    act(() => runtime!.accessContext.signIn());
    const panel = await screen.findByTestId("cloud-sync-panel");
    await within(panel).findByTestId("cloud-drive-connect");
    expect(panel.textContent).not.toContain("uploads");
    expect(screen.queryByTestId("canvas-sync-sheet")).toBeNull();
    expect(cloudEnableSync).not.toHaveBeenCalled();
  });

  async function setupSyncOff() {
    let synced = false;
    const cloudStatus = vi.fn(async () => ({
      connected: true,
      settled: true,
      email: "me@example.com",
      serverUrl: "https://sync.example.com",
      workspaceSynced: synced,
      workspaceSyncConnected: synced,
    }));
    const cloudEnableSync = vi.fn(async () => {
      synced = true;
    });
    setupBridge({ cloudStatus, cloudEnableSync });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(cloudStatus).toHaveBeenCalled());
    await act(async () => {});
    const enableAndClose = async () => {
      act(() => runtime!.accessContext.openSyncSettings());
      const sheet = await screen.findByTestId("canvas-sync-sheet");
      const toggle = await within(sheet).findByRole("switch", { name: "Sync this workspace" });
      await act(async () => fireEvent.click(toggle));
      fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    };
    return { cloudEnableSync, enableAndClose, notices: runtime!.notices };
  }

  it("retires a failed setup notice when sync is retried from Settings", async () => {
    const { cloudEnableSync, enableAndClose, notices } = await setupSyncOff();
    const reason = "dohc could not start syncing this workspace. The server is full.";
    cloudEnableSync.mockRejectedValueOnce(new Error(reason));
    const other = "dohc could not open this folder.";
    act(() => notices.reportFailure({ message: other }));
    await enableAndClose();
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(reason);

    await enableAndClose();
    expect(cloudEnableSync).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(reason)).toBeNull();
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    const center = await screen.findByTestId("notice-center");
    expect(center.textContent).toContain(other);
    expect(center.textContent).not.toContain(reason);
  });

  it("only shows the latest setup notice across Settings visits", async () => {
    const { cloudEnableSync, enableAndClose } = await setupSyncOff();
    const first = deferred();
    const second = deferred();
    cloudEnableSync.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await enableAndClose();
    await enableAndClose();
    await act(async () => second.reject(new Error("The server is full.")));
    await act(async () => first.reject(new Error("The server is busy.")));
    const toast = screen.getByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("The server is full.");
    fireEvent.click(within(toast).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("canvas-sync-sheet");
    expect(cloudEnableSync).toHaveBeenCalledTimes(2);
  });

  it("drops a finished sign-in's upload once its setup is closed", async () => {
    const cloudEnableSync = vi.fn(async () => undefined);
    let answer: Record<string, unknown> = { connected: false, settled: true };
    const cloudStatus = vi.fn(async () => answer);
    setupBridge({
      cloudStatus,
      cloudEnableSync,
      insecureLoopbackServersForTests: false,
      openExternalUrl: vi.fn(async () => undefined),
      cloudLoginStart: vi.fn(async () => ({
        userCode: "ABCD",
        verificationUri: "https://dohc.example.test/device",
        attempt: 4,
      })),
      cloudLoginPoll: vi.fn(async () => {
        answer = { connected: true, settled: false, sessionKey: "me" };
        return { status: "complete", email: "me@example.com" };
      }),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(cloudStatus).toHaveBeenCalled());
    await act(async () => {});
    act(() => runtime!.accessContext.openSyncSettings());
    fireEvent.click(await screen.findByTestId("settings-cloud-connect"));
    fireEvent.change(await screen.findByTestId("cloud-server-url"), {
      target: { value: "https://dohc.example.test" },
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByTestId("cloud-connect-start"));
      await screen.findByTestId("cloud-user-code");
      await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
      await waitFor(() => expect(screen.queryByTestId("cloud-sync-panel")).toBeNull());
    } finally {
      vi.useRealTimers();
    }
    fireEvent.click(screen.getByRole("tab", { name: "Sharing" }));
    answer = { connected: true, settled: true, sessionKey: "me", workspaceSynced: false };
    fireEvent.click(screen.getByRole("tab", { name: "Sync" }));
    act(() => runtime!.accessContext.openSyncSettings());
    await act(async () => {});
    expect(cloudEnableSync).not.toHaveBeenCalled();
  });

  it("keeps a waiting Share when your own server's form closes back to Settings", async () => {
    let answer: Record<string, unknown> = { connected: false, settled: true };
    const cloudStatus = vi.fn(async () => answer);
    setupBridge({
      cloudStatus,
      listWorkspaceFiles: vi.fn(async () => ({
        files: [{ path: "plan.md" }],
        folders: [],
        visibility: { status: "ready" },
      })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(cloudStatus).toHaveBeenCalled());
    await act(async () => {});
    act(() => runtime!.accessContext.share!("plan.md"));
    const setup = await screen.findByTestId("share-setup");
    fireEvent.click(within(setup).getByRole("button", { name: "Sign in" }));
    fireEvent.click(await screen.findByTestId("settings-cloud-connect"));
    const panel = await screen.findByTestId("cloud-sync-panel");
    // Closing reads the status again, and sync is on by then.
    answer = {
      connected: true,
      settled: true,
      sessionKey: "me",
      workspaceSynced: true,
      workspaceSyncConnected: true,
    };
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("cloud-sync-panel")).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("canvas-sync-sheet")).toBeNull());
    expect(await screen.findByRole("dialog", { name: /Share/u })).toBeTruthy();
  });

  it.each(
    Object.entries(CANVAS_TARGETS).filter(
      ([kind]) => !["conflicts", "server-connection", "sharing-declined"].includes(kind),
    ),
  )("opens a %s Notice target, or says why it cannot", async (_kind, { target, opens, says }) => {
    setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        sharingDeclined: [declined("Plans/large.md", "object-1")],
      })),
    });
    const desk = {
      openChat: vi.fn(),
      openAgentSettings: vi.fn(),
      openCanvasSettings: vi.fn(),
      openThreadWidget: vi.fn(() => null),
    };
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(desk.openCanvasSettings, { ...desk, onRuntime: (next) => (runtime = next) });
    // The status has loaded, so a too-large document's Notice can open.
    await screen.findByTestId("sharing-declined-toast");

    act(() => runtime!.openNoticeTarget(target));
    if (opens && "surface" in opens) {
      const surface = await screen.findByTestId(opens.surface);
      if (opens.shows !== undefined) expect(surface.textContent).toContain(opens.shows);
      if (opens.query !== undefined)
        expect(within(surface).getByLabelText<HTMLInputElement>("Filter files").value).toBe(
          opens.query,
        );
    }
    if (opens && "desk" in opens)
      await waitFor(() => expect(desk[opens.desk]).toHaveBeenCalledWith(opens.with));
    if (says !== undefined) expect(await screen.findByText(says)).toBeTruthy();
    else expect(screen.queryByText(/dohc cannot open/)).toBeNull();
  });

  it("says why a thread's Notice can't open its canvas", async () => {
    setupBridge();
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), {
      openThreadWidget: () => "The canvas is gone.",
      onRuntime: (next) => (runtime = next),
    });
    act(() => runtime!.openNoticeTarget({ to: "thread-widget", canvas: "gone", link: "link-1" }));
    expect(await screen.findByText("The canvas is gone.")).toBeTruthy();
  });

  it("opens Main's App access for an app that waits", async () => {
    setupBridge();
    const showAppAccess = vi.fn();
    const wait = {
      store: "local",
      noticeId: "app-waits:1",
      kind: "app-waits",
      workspaceId: WORKSPACE.workspaceId,
      title: "board waits for you",
      body: "It asks to use Stock.",
      target: { path: "apps/board" },
      readAtMs: null,
    } as NoticeRow;
    renderHost(vi.fn(), {
      showAppAccess,
      sentNotices: { notices: [wait], settled: true } as unknown as SentNotices,
    });
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const center = await screen.findByTestId("notice-center");
    fireEvent.click(await within(center).findByRole("button", { name: "App access" }));
    expect(showAppAccess).toHaveBeenCalledExactlyOnceWith("apps/board", "main");
  });

  it("opens Publish app, or a person's apps in Share, for a shared app that waits", async () => {
    const status = { connected: true, sessionKey: "me", settled: true, workspaceSynced: true };
    const cloudStatus = vi.fn(async (): Promise<unknown> => status);
    const session = new Set<(event: object) => void>();
    const onCloudSessionChanged = vi.fn((listener: (event: object) => void) => {
      session.add(listener);
      return () => session.delete(listener);
    });
    setupBridge({ cloudStatus, onCloudSessionChanged });
    const showPublish = vi.fn();
    const canvas = "11111111-2222-4333-8444-555555555555";
    const wait = (share: string, sharedApp: NoticeRow["sharedApp"]) =>
      ({
        store: "local",
        noticeId: `app-waits:${share}`,
        kind: "app-waits",
        workspaceId: WORKSPACE.workspaceId,
        title: "board waits for you",
        body: share,
        target: { path: "apps/board", share },
        sharedApp,
        readAtMs: 1,
      }) as NoticeRow;
    const notices = [
      wait("link", { account: "me", grantId: null, live: null }),
      wait("g", { account: "me", grantId: "g", live: null, reference: "r", canvas }),
    ];
    renderHost(vi.fn(), {
      showPublish,
      sentNotices: { notices, settled: true } as unknown as SentNotices,
    });
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const center = await screen.findByTestId("notice-center");
    fireEvent.click(await within(center).findByRole("button", { name: "Publish app" }));
    expect(showPublish).toHaveBeenCalledExactlyOnceWith("apps/board");
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    fireEvent.click(
      await within(await screen.findByTestId("notice-center")).findByRole("button", {
        name: "Manage apps",
      }),
    );
    expect(await screen.findByTestId("share-dialog")).toBeTruthy();
    fireEvent.click(
      within(screen.getByTestId("share-dialog")).getByRole("button", { name: "Close" }),
    );
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    expect(await screen.findAllByText("board waits for you")).toHaveLength(2);
    // Another account signs in. Its list and status haven't loaded, so the window still holds the old rows.
    cloudStatus.mockReturnValue(new Promise(() => {}));
    act(() =>
      session.forEach((tell) => tell({ sessionKey: "other", phase: "changing", settled: false })),
    );
    expect(screen.queryByText("board waits for you")).toBeNull();
  });

  // A Notice from another workspace, such as a mention, names the message but
  // not its Room; a work link to a file's conversation names no Room either.
  it("opens a chat Notice that names no Room in the Room holding its thread, and a file conversation's link as named", async () => {
    const room = { id: "chan-1", kind: "group", name: "Walks" };
    const api = setupBridge({
      listChatChannels: vi.fn(async () => ({ channels: [room], fileThreads: [] })),
      listChannelThreads: vi.fn(async ({ lane }: { lane: "chat" | "posts" }) => ({
        threads: lane === "chat" ? [{ id: "thread-1", title: "Saturday walk" }] : [],
      })),
    }).api;
    const desk = { openChat: vi.fn(), openAgentSettings: vi.fn() };
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { ...desk, onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");

    act(() => runtime!.openNoticeTarget({ to: "chat", thread: "thread-1", message: "msg-1" }));
    await waitFor(() =>
      expect(desk.openChat).toHaveBeenCalledWith({
        channelId: "chan-1",
        threadId: "thread-1",
        messageId: "msg-1",
      }),
    );

    act(() =>
      runtime!.openNoticeTarget({ to: "chat", channel: null, thread: "file-1", message: "msg-2" }),
    );
    expect(desk.openChat).toHaveBeenLastCalledWith({
      channelId: null,
      threadId: "file-1",
      messageId: "msg-2",
    });
    expect(api.listChatChannels).toHaveBeenCalledTimes(1);
  });

  it("opens a reply's Notice in its file, at that reply", async () => {
    const thread = { id: "thread-c", title: "Friday plan", createdAtMs: 1, updatedAtMs: 1 };
    setupBridge({
      listChatChannels: vi.fn(async () => ({
        channels: [],
        fileThreads: [{ ...thread, path: "Notes/plan.md" }],
      })),
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [
          {
            thread,
            messages: [
              commentMessage("first-c", thread.id, "Dawn is 5:40.", "Sam"),
              commentMessage("reply-c", thread.id, "Leave at 5.", "Sam"),
              commentMessage("later-c", thread.id, "Agreed.", "Sam"),
            ],
            resolvedMarks: [],
            viewerAuthorId: "me",
          },
        ],
      })),
    });
    const scrolled: Element[] = [];
    recordScrolls((element) => scrolled.push(element));
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { openChat: vi.fn(), onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");

    act(() => runtime!.openNoticeTarget({ to: "chat", thread: "thread-c", message: "reply-c" }));
    const [card] = await screen.findAllByTestId("file-comment");
    await waitFor(() => expect(card!.getAttribute("aria-current")).toBe("true"));
    const reply = within(card!).getByText("Leave at 5.").closest("li");
    // The card can be taller than the column, so the reply itself comes into
    // view, not the card or its last message.
    await waitFor(() => expect(scrolled.at(-1)).toBe(reply));
  });

  it("opens a comment's Notice in its file, at that comment", async () => {
    const thread = { id: "thread-c", title: "Friday plan", createdAtMs: 1, updatedAtMs: 1 };
    // A person's comment goes by its first line, spaces collapsed and cut at 80.
    const long = "Could we  leave a little later, since the first train only reaches Inari at six?";
    const untitled = { id: "thread-d", title: `${long.replace(/\s+/g, " ").slice(0, 79)}…` };
    const messages: Record<string, { body: string; authorKind: string }> = {
      "thread-c": { body: "Dawn is 5:40.", authorKind: "agent" },
      "thread-d": { body: long, authorKind: "human" },
    };
    setupBridge({
      listChatChannels: vi.fn(async () => ({
        channels: [],
        fileThreads: [{ ...thread, path: "Notes/plan.md" }],
      })),
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [thread, { ...untitled, createdAtMs: 2, updatedAtMs: 2 }].map((each) => ({
          thread: each,
          messages: [
            {
              id: `message-${each.id}`,
              threadId: each.id,
              presentation: { group: messages[each.id]!.authorKind, hue: null, self: false },
              authorKind: messages[each.id]!.authorKind,
              authorDisplayName: "Someone",
              body: messages[each.id]!.body,
              createdAtMs: 1,
            },
          ],
          resolvedMarks: [],
          viewerAuthorId: "me",
        })),
      })),
    });
    const scrolled: Element[] = [];
    recordScrolls((element) => scrolled.push(element));
    const desk = { openChat: vi.fn(), openAgentSettings: vi.fn() };
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { ...desk, onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");

    act(() => runtime!.openNoticeTarget({ to: "chat", thread: "thread-c" }));
    expect((await screen.findByTestId("canvas-file-modal")).textContent).toContain("Notes/plan.md");
    await waitFor(() => expect(screen.getAllByTestId("file-comment")).toHaveLength(2));
    const [card, person] = screen.getAllByTestId("file-comment");
    await waitFor(() => expect(card!.getAttribute("aria-current")).toBe("true"));
    expect(scrolled).toContain(card);
    expect(within(card!).getByTestId("file-comment-title").textContent).toBe("Friday plan");
    expect(within(person!).queryByTestId("file-comment-title")).toBeNull();
    expect(screen.getByTestId("file-comments").parentElement!.hidden).toBe(false);
    expect(desk.openChat).not.toHaveBeenCalled();
  });

  it("resolves a comment with a ✅ on its latest message, which only its resolver takes back", async () => {
    const thread = (id: string, title: string) => ({ id, title, createdAtMs: 1, updatedAtMs: 1 });
    type Tick = { messageId: string; authorId: string; kind: "human" | "agent"; name: string };
    const ticks: Record<string, Tick[]> = {
      // Mine, on the reply: resolved, and I may open it again.
      "thread-mine": [{ messageId: "reply-mine", authorId: "me", kind: "human", name: "Ice" }],
      // A ✅ on the first message no longer counts once someone replied.
      "thread-replied": [
        { messageId: "first-replied", authorId: "kai", kind: "human", name: "Kai" },
      ],
      // My agent's ✅ is its own: I open it again by replying.
      "thread-agent": [{ messageId: "first-agent", authorId: "me", kind: "agent", name: "Agent" }],
    };
    const setChatReaction = vi.fn(
      async (set: { threadId: string; messageId: string; state: string }) => {
        if (set.state === "added")
          ticks[set.threadId]!.push({
            messageId: set.messageId,
            authorId: "me",
            kind: "human",
            name: "Ice",
          });
        return {};
      },
    );
    const messagesOf = (threadId: string) =>
      threadId === "thread-agent"
        ? [commentMessage("first-agent", threadId, "Book seats")]
        : [
            commentMessage(threadId.replace("thread", "first"), threadId, "A comment"),
            commentMessage(threadId.replace("thread", "reply"), threadId, "A reply"),
          ];
    setupBridge({
      // Main answers with the ✅ on each comment's latest message only.
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [
          thread("thread-mine", "Fix the date"),
          thread("thread-replied", "Earlier train"),
          thread("thread-agent", "Book seats"),
        ].map((each) => {
          const messages = messagesOf(each.id);
          return {
            thread: each,
            messages,
            resolvedMarks: ticks[each.id]!.flatMap((tick, index) =>
              tick.messageId === messages.at(-1)!.id
                ? [
                    {
                      reactionId: `reaction-${index}`,
                      messageId: tick.messageId,
                      threadId: each.id,
                      emoji: "✅",
                      authorId: tick.authorId,
                      authorKind: tick.kind,
                      authorDisplayName: tick.name,
                    },
                  ]
                : [],
            ),
            viewerAuthorId: "me",
          };
        }),
      })),
      setChatReaction,
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));

    // One comment is open, so the column opens by itself and counts it alone.
    await waitFor(() => expect(screen.getAllByTestId("file-comment")).toHaveLength(3));
    expect(screen.getByTestId("file-comments-toggle").textContent).toContain("1");
    const resolved = screen.getByTestId("file-comments-resolved");
    expect(within(resolved).getByText("Resolved (2)")).toBeTruthy();
    const [open] = screen.getAllByTestId("file-comment");
    expect(resolved.contains(open!)).toBe(false);
    expect(open!.dataset.threadId).toBe("thread-replied");

    // The person reached it from its highlight, then resolves it.
    recordScrolls(() => {});
    act(() =>
      requestFileComment("ws-canvas-1", "Notes/plan.md", {
        kind: "open",
        threadIds: ["thread-replied"],
      }),
    );
    await waitFor(() => expect(open!.getAttribute("aria-current")).toBe("true"));
    // A half-typed reply survives the move.
    fireEvent.change(within(open!).getByTestId("file-comment-reply-composer"), {
      target: { value: "Half a thought" },
    });
    fireEvent.click(within(open!).getByTestId("file-comment-resolve"));
    await waitFor(() =>
      expect(setChatReaction).toHaveBeenCalledWith({
        workspaceId: "ws-canvas-1",
        threadId: "thread-replied",
        messageId: "reply-replied",
        emoji: "✅",
        state: "added",
      }),
    );
    // It moves under Resolved, which stays closed.
    await waitFor(() => expect(within(resolved).getByText("Resolved (3)")).toBeTruthy());
    expect((resolved as HTMLDetailsElement).open).toBe(false);
    const moved = resolved.querySelector<HTMLElement>('[data-thread-id="thread-replied"]')!;
    expect(
      within(moved).getByTestId<HTMLTextAreaElement>("file-comment-reply-composer").value,
    ).toBe("Half a thought");
    const [mine, , agent] = within(resolved).getAllByTestId("file-comment");
    expect(within(agent!).getByTestId("file-comment-resolved-by").textContent).toBe(
      "Resolved by Agent",
    );
    expect(within(agent!).queryByText("Open again")).toBeNull();
    fireEvent.click(within(mine!).getByText("Open again"));
    await waitFor(() =>
      expect(setChatReaction).toHaveBeenLastCalledWith(
        expect.objectContaining({
          threadId: "thread-mine",
          messageId: "reply-mine",
          state: "removed",
        }),
      ),
    );
  });

  it("posts a local file reply with an explicit local session", async () => {
    const thread = { id: "thread-local", title: "Timing", createdAtMs: 1, updatedAtMs: 1 };
    const sendChatMessage = vi.fn(async () => ({}));
    setupBridge({
      cloudStatus: async () => ({ connected: false, settled: true }),
      listFileComments: async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [
          {
            thread,
            messages: [commentMessage("first-local", thread.id, "What time?", "Kit")],
            resolvedMarks: [],
            viewerAuthorId: "me",
          },
        ],
      }),
      sendChatMessage,
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderCommentHost((next) => (runtime = next));
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));
    fireEvent.click(await screen.findByTestId("file-comment"));
    const reply = await screen.findByTestId<HTMLTextAreaElement>("file-comment-reply-composer");
    fireEvent.change(reply, { target: { value: "At five." } });
    fireEvent.submit(reply.closest("form")!);
    await waitFor(() =>
      expect(sendChatMessage).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        threadId: thread.id,
        body: "At five.",
        sessionKey: null,
      }),
    );
    await waitFor(() => expect(reply.value).toBe(""));
  });

  it("opens a comment again for everyone with a reply when someone else resolved it too", async () => {
    const thread = { id: "thread-both", title: "Timing", createdAtMs: 1, updatedAtMs: 1 };
    const tick = (authorId: string, name: string) => ({
      reactionId: `reaction-${authorId}`,
      messageId: "reply-both",
      threadId: thread.id,
      emoji: "✅",
      authorId,
      authorKind: "human",
      authorDisplayName: name,
    });
    const setChatReaction = vi.fn(async () => ({}));
    // The reply posts slowly, so a second click lands while it is on its way.
    let posted = () => {};
    const sendChatMessage = vi.fn(
      () => new Promise<object>((resolve) => (posted = () => resolve({}))),
    );
    setupBridge({
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [
          {
            thread,
            messages: [
              commentMessage("first-both", thread.id, "Is 5 too early?", "Kit"),
              commentMessage("reply-both", thread.id, "5 is fine.", "Kit"),
            ],
            resolvedMarks: [tick("me", "Ice"), tick("sam", "Sam")],
            viewerAuthorId: "me",
          },
        ],
      })),
      setChatReaction,
      cloudStatus: async () => ({ connected: true, settled: true, sessionKey: "me" }),
      sendChatMessage,
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderCommentHost((next) => (runtime = next));
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));

    const card = await screen.findByTestId("file-comment");
    expect(within(card).getByTestId("file-comment-resolved-by").textContent).toBe(
      "Resolved by Ice, Sam",
    );
    // Taking back only my ✅ would leave Sam's, and only Sam takes that back.
    fireEvent.click(within(card).getByText("Open again"));
    fireEvent.click(within(card).getByText("Open again"));
    await waitFor(() =>
      expect(sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "ws-canvas-1",
        threadId: "thread-both",
        body: "Opened again",
        sessionKey: "me",
      }),
    );
    act(() => posted());
    expect(sendChatMessage).toHaveBeenCalledOnce();
    expect(setChatReaction).not.toHaveBeenCalled();
  });

  it("shows conflicts above every open window, and above them the History they open", async () => {
    const listHistory = vi.fn(async () => ({ status: "updating" }));
    setupBridge({
      listHistory,
      listWorkspaceVersionConflicts: vi.fn(async () => ({
        conflicts: [
          {
            conflictId: "c-1",
            path: "Notes/plan.md",
            sourceVersionId: "main",
            targetVersionId: "main",
            origin: "sync",
            contentKind: "text",
            currentText: "Bring a small baglarge backpack.",
            incomingText: "Bring a large backpack.",
            baseText: "Bring a big suitcase.",
            waitingVersion: null,
            incomingPath: null,
            review: { id: "r-1" },
          },
        ],
        nextAfterConflictId: null,
      })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");
    const windows = () => document.querySelectorAll("[data-dohc-modal]").length;
    act(() => runtime!.openHomeFile("Notes/plan.md"));
    await waitFor(() => expect(windows()).toBe(1));
    act(() => runtime!.openNoticeTarget({ to: "sync-settings" }));
    await waitFor(() => expect(windows()).toBe(2));
    act(() => runtime!.openNoticeTarget({ to: "conflicts" }));
    const question = await screen.findByTestId("conflict-review-dialog");
    // The windows below stay open, with what they hold.
    expect(windows()).toBe(3);
    expect(topModalPanel()!.contains(question)).toBe(true);

    fireEvent.click(await screen.findByTestId("version-conflict-open-history"));
    const history = await screen.findByTestId("canvas-home-history-modal");
    expect(topModalPanel()).toBe(history);
    expect(listHistory).toHaveBeenCalledWith(
      expect.objectContaining({ pathPrefix: "Notes/plan.md" }),
    );
    // One of the two dims the window.
    const dims = () => question.closest("[data-dohc-modal]")!.classList.contains("bg-scrim");
    expect(dims()).toBe(false);
    fireEvent.click(within(history).getByLabelText("Close"));
    expect(screen.queryByTestId("canvas-home-history-modal")).toBeNull();
    expect(dims()).toBe(true);
  });

  it("opens a section a comment links to at that section", async () => {
    const thread = { id: "thread-s", title: "Steps", createdAtMs: 1, updatedAtMs: 1 };
    setupBridge({
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [
          {
            thread,
            messages: [
              commentMessage(
                "first-s",
                thread.id,
                "Follow @[Notes/steps.md#packing] first.",
                "Sam",
              ),
            ],
            resolvedMarks: [],
            viewerAuthorId: "me",
          },
        ],
      })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));

    const card = await screen.findByTestId("file-comment");
    fireEvent.click(within(card).getByLabelText("Open Notes/steps.md at #packing"));
    await waitFor(() =>
      expect(fileModalOpened.at(-1)).toEqual({
        path: "Notes/steps.md",
        heading: { anchor: "packing", nonce: expect.any(Number) },
      }),
    );
  });

  it("drops a comment's draft on Escape and keeps the file window open", async () => {
    setupBridge({
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [],
      })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));
    await screen.findByTestId("canvas-file-modal");

    fireEvent.click(screen.getByTestId("file-comments-toggle"));
    fireEvent.click(await screen.findByTestId("file-comment-new"));
    fireEvent.keyDown(await screen.findByTestId("file-comment-draft-composer"), {
      key: "Escape",
    });
    expect(screen.queryByTestId("file-comment-draft")).toBeNull();
    expect(screen.getByTestId("canvas-file-modal")).toBeTruthy();
  });

  it("asks again whether this viewer may comment once a sign-in settles", async () => {
    const sessions = new Set<(event: { phase: "changing" | "ready" }) => void>();
    let canComment = false;
    setupBridge({
      onCloudSessionChanged: vi.fn((listener: (event: { phase: "changing" | "ready" }) => void) => {
        sessions.add(listener);
        return () => sessions.delete(listener);
      }),
      listFileComments: vi.fn(async () => ({ fileObjectId: "object-1", canComment, comments: [] })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));
    fireEvent.click(await screen.findByTestId("file-comments-toggle"));
    await screen.findByTestId("file-comments-empty");
    expect(screen.queryByTestId("file-comment-new")).toBeNull();

    canComment = true;
    act(() => {
      for (const listener of sessions) listener({ phase: "ready" });
    });
    await screen.findByTestId("file-comment-new");
  });

  it("tells a signed-out reader to sign in to comment, in place of No comments", async () => {
    const sessions = new Set<(event: { phase: "changing" | "ready" }) => void>();
    let signedIn = false;
    setupBridge({
      onCloudSessionChanged: vi.fn((listener: (event: { phase: "changing" | "ready" }) => void) => {
        sessions.add(listener);
        return () => sessions.delete(listener);
      }),
      listFileComments: vi.fn(async () =>
        signedIn
          ? { fileObjectId: "object-1", canComment: true, comments: [] }
          : {
              fileObjectId: "object-1",
              canComment: false,
              commentBlockedBy: "signed-out" as const,
              comments: [],
            },
      ),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));
    fireEvent.click(await screen.findByTestId("file-comments-toggle"));
    expect((await screen.findByTestId("file-comments-blocked")).textContent).toBe(
      "Sign in to the account that received this share to comment.",
    );
    expect(screen.queryByTestId("file-comments-empty")).toBeNull();

    signedIn = true;
    act(() => {
      for (const listener of sessions) listener({ phase: "ready" });
    });
    await screen.findByTestId("file-comment-new");
    expect(screen.queryByTestId("file-comments-blocked")).toBeNull();
  });

  it("keeps a new comment's draft when the one cancelled while posting lands", async () => {
    const started = Promise.withResolvers<{ thread: { id: string } }>();
    const createFileChat = vi.fn(() => started.promise);
    const sendChatMessage = vi.fn(async () => ({}));
    setupBridge({
      listFileComments: vi.fn(async () => ({
        fileObjectId: "object-1",
        canComment: true,
        comments: [],
      })),
      createFileChat,
      cloudStatus: async () => ({ connected: true, settled: true, sessionKey: "me" }),
      sendChatMessage,
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderCommentHost((next) => (runtime = next));
    await screen.findByTestId("canvas-body");
    act(() => runtime!.openHomeFile("Notes/plan.md"));
    fireEvent.click(await screen.findByTestId("file-comments-toggle"));
    fireEvent.click(await screen.findByTestId("file-comment-new"));
    const first = await screen.findByTestId("file-comment-draft-composer");
    fireEvent.change(first, { target: { value: "First" } });
    fireEvent.submit(first.closest("form")!);
    await waitFor(() => expect(createFileChat).toHaveBeenCalledOnce());
    fireEvent.click(within(screen.getByTestId("file-comment-draft")).getByText("Cancel"));
    fireEvent.click(screen.getByTestId("file-comment-new"));
    fireEvent.change(await screen.findByTestId("file-comment-draft-composer"), {
      target: { value: "Second" },
    });

    await act(async () => started.resolve({ thread: { id: "thread-first" } }));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledOnce());
    expect(sendChatMessage).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      threadId: "thread-first",
      body: "First",
      sessionKey: "me",
    });
    expect((screen.getByTestId("file-comment-draft-composer") as HTMLTextAreaElement).value).toBe(
      "Second",
    );
  });

  it("opens an automation Notice in its Collection's ⚡ panel, at the run or at its switch", async () => {
    fileModalFocus.length = 0;
    const findAutomationCollection = vi.fn(async ({ automationId }: { automationId: string }) =>
      automationId === "nightly"
        ? { status: "found", collectionPath: "tasks", dataset: null }
        : automationId === "restock"
          ? {
              status: "found",
              collectionPath: "Stock",
              dataset: { datasetPath: "Stock/dataset.json", tableId: "table-2" },
            }
          : { status: "missing" },
    );
    setupBridge({ findAutomationCollection });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("canvas-body");

    // A switched-off automation opens at its switch.
    act(() => runtime!.openNoticeTarget({ to: "automation-controls", automation: "nightly" }));
    expect((await screen.findByTestId("canvas-file-modal")).textContent).toContain(
      "tasks/collection.yaml",
    );
    await waitFor(() =>
      expect(fileModalFocus).toContainEqual(
        expect.objectContaining({
          path: "tasks/collection.yaml",
          automationId: "nightly",
          run: null,
          controls: true,
        }),
      ),
    );

    // A run opens on the List whose panel lists the automation, at that run.
    act(() => runtime!.openNoticeTarget({ to: "automation", automation: "restock", run: "run-1" }));
    await waitFor(() =>
      expect(fileModalFocus).toContainEqual(
        expect.objectContaining({
          path: "Stock/dataset.json",
          tableId: "table-2",
          automationId: "restock",
          run: "run-1",
          controls: false,
        }),
      ),
    );

    // One this computer does not run says so.
    act(() => runtime!.openNoticeTarget({ to: "automation", automation: "gone" }));
    expect(await screen.findByText(AUTOMATION_NOT_HERE_NOTE)).toBeTruthy();
  });

  it("opens the file a Too large to edit live with others Notice names", async () => {
    setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        sharingDeclined: [declined("Plans/large.md", "object-1")],
      })),
    });
    renderHost();

    const toast = await screen.findByTestId("sharing-declined-toast");
    fireEvent.click(within(toast).getByRole("button", { name: "Open document" }));
    const modal = await screen.findByTestId("canvas-file-modal");
    expect(modal.textContent).toContain("Plans/large.md");
  });

  it("opens each of two too-large documents asked for at once, without a false warning", async () => {
    const answers: Array<() => void> = [];
    const listWorkspaceVersions = vi.fn(
      () =>
        new Promise((resolve) =>
          answers.push(() => resolve({ versions: [], activeVersionId: "main" })),
        ),
    );
    setupBridge({
      listWorkspaceVersions,
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        sharingDeclined: [declined("Plans/a.md", "object-a"), declined("Plans/b.md", "object-b")],
      })),
    });
    let runtime: CanvasRuntimeHandle | null = null;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findAllByTestId("sharing-declined-toast");
    // The canvas reads which version is open once, before anything is asked for.
    await waitFor(() => expect(answers).toHaveLength(1));
    await act(async () => answers.pop()!());

    for (const objectId of ["object-a", "object-b"])
      act(() => runtime!.openNoticeTarget({ to: "sharing-declined", versionId: "main", objectId }));
    await waitFor(() => expect(answers).toHaveLength(2));
    // The first answer lands first.
    await act(async () => answers[0]!());
    await act(async () => answers[1]!());
    expect((await screen.findByTestId("canvas-file-modal")).textContent).toContain("Plans/b.md");
    expect(screen.queryByText(/could not check which version/)).toBeNull();
  });

  it("resumes live editing from the Notice and names a document that fails again", async () => {
    const resumeOwnerLiveDocument = vi.fn(async ({ path }: { path: string }) => {
      if (path === "Plans/big.md") throw new Error("It is larger than 256 KB.");
      return {};
    });
    setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        ownerLiveDelivery: "retrying",
        ownerLiveDeliveryReason: "session-host-refused",
      })),
      listOwnerLiveDocuments: vi.fn(async () => ({
        documents: ["Plans/a.md", "Plans/big.md"].map((path) => ({
          path,
          objectId: `object-${path}`,
          status: "unavailable",
          reason: "session-host-refused",
          canResume: true,
        })),
        nextCursor: null,
      })),
      resumeOwnerLiveDocument,
    });
    renderHost(vi.fn());
    fireEvent.click(await screen.findByTestId("owner-live-delivery-toast-action"));
    expect(
      await screen.findByText(
        'dohc could not start live editing for "Plans/big.md". It is larger than 256 KB.',
      ),
    ).toBeTruthy();
    expect(resumeOwnerLiveDocument.mock.calls.map(([input]) => input.path)).toEqual([
      "Plans/a.md",
      "Plans/big.md",
    ]);
  });

  const proposal = {
    proposalId: "proposal-1",
    shareId: "share-1",
    proposedByEmail: "ana@example.test",
    createdAtMs: 1,
    ops: 1,
  };

  function proposalSessions(
    listShareProposals: () => Promise<{ proposals: (typeof proposal)[] }>,
    readShareProposalChanges?: () => Promise<unknown>,
  ) {
    const listeners = new Set<(event: object) => void>();
    setupBridge({
      listShareProposals,
      readShareProposalChanges,
      cloudStatus: vi.fn(async () => ({ connected: true, settled: true, sessionKey: "first" })),
      onCloudSessionChanged: (listener: (event: object) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    renderHost();
    return (phase: "ready" | "changing", sessionKey: string | null) =>
      act(() =>
        listeners.forEach((listener) =>
          listener({ phase, sessionKey, settled: phase === "ready" }),
        ),
      );
  }

  it("drops old proposal notices on sign-out even if the next list fails", async () => {
    const replacement = Promise.withResolvers<{ proposals: (typeof proposal)[] }>();
    const listShareProposals = vi
      .fn(() => replacement.promise)
      .mockResolvedValueOnce({ proposals: [proposal] });
    const change = proposalSessions(listShareProposals);
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const title = "Changes from ana@example.test";
    await screen.findByText(title);
    change("changing", null);
    expect(screen.queryByText(title)).toBeNull();
    expect(listShareProposals).toHaveBeenCalledTimes(1);
    change("ready", null);
    await waitFor(() => expect(listShareProposals).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(title)).toBeNull();
    await act(async () => replacement.reject(new Error("No proposals available")));
    expect(screen.queryByText(title)).toBeNull();
  });

  it("opens a sender's proposed changes from Notices before opening Sharing", async () => {
    const listShareProposals = vi.fn(async () => ({ proposals: [proposal] }));
    const readShareProposalChanges = vi.fn(async () => ({
      proposedByEmail: "ana@example.test",
      files: [],
    }));
    const change = proposalSessions(listShareProposals, readShareProposalChanges);
    await waitFor(() => expect(listShareProposals).toHaveBeenCalledOnce());
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const center = within(await screen.findByTestId("notice-center"));
    await center.findByText("Changes from ana@example.test");
    fireEvent.click(center.getByRole("button", { name: "Review" }));
    await screen.findByTestId("proposal-review-dialog");
    await waitFor(() =>
      expect(readShareProposalChanges).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        proposalId: "proposal-1",
      }),
    );
    change("changing", "first");
    change("ready", "first");
    expect(screen.getByTestId("proposal-review-dialog")).toBeTruthy();
    change("changing", "second");
    expect(screen.queryByTestId("proposal-review-dialog")).toBeNull();
  });

  it("checks saved list edits after a retry cancels pending workspace activity", async () => {
    const listWorkspaceFiles = vi.fn(async () => ({ files: [], folders: [] }));
    const { emitActivity } = setupBridge({ listWorkspaceFiles });
    const view = renderHost(undefined, { ready: false, statusReady: true });
    act(() => emitActivity([], { pathSetChanged: true }));
    view.rerender(hostElement(undefined, { ready: false, statusReady: false }));
    view.rerender(hostElement(undefined, { ready: true }));
    await waitFor(() =>
      expect(listWorkspaceFiles).toHaveBeenCalledWith(
        expect.objectContaining({ includeListDelivery: true }),
      ),
    );
  });

  it("shows an open unsent note on its shared folder and refreshes stale access on reconnect", async () => {
    const row = {
      kind: "share",
      shareId: "share-1",
      grantId: "ana",
      via: "named",
      granterUserId: "owner",
      granterEmail: null,
      recipientUserId: "user-ana",
      recipientEmail: "ana@example.test",
      subjectName: "Plans",
      sharerName: null,
      selector: { paths: ["Plans"], versionId: null },
      access: "view",
      status: "active",
      generation: 1,
    };
    const listSharingAccess = vi.fn(async ({ lane }: { lane: string }) => ({
      ref: null,
      rows: lane === "granted" ? [row] : [],
      visibility: "visible",
      coverage: { kind: lane, complete: true, observation: "interval" },
      unknownReason: null,
      checkedAtMs: 1,
      freshness: lane === "granted" ? "stale" : "fresh",
      nextCursor: null,
    }));
    const unsent = { ...SYNCED, notSentWhileOpen: ["Plans/first.md"] };
    let status: SyncStatusResult = {
      ...unsent,
      state: "sync-failed",
      syncFailure: { cause: "server-unreachable", detail: "Offline", sinceMs: 123, attempts: 1 },
    };
    const { api, emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async () => status),
      requestAccessRefresh: vi.fn(async () => ({ status: "checked" })),
      listSharingAccess,
      listRelayShareLinks: vi.fn(async () => ({ links: [] })),
      getShareCopyDetails: vi.fn(async () => ({ status: "ended" })),
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(undefined, { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalled());
    act(() => runtime!.accessContext.openSyncSettings());
    fireEvent.click(await screen.findByRole("tab", { name: "Sharing" }));
    await screen.findByTestId("sharing-item-toggle");
    expect(screen.getByTestId("sharing-row-note").textContent).toContain(
      "1 open note has not been sent yet.",
    );
    listSharingAccess.mockClear();
    // A cleared failure without a completed sync may just mean sync stopped.
    status = unsent;
    act(() => emitActivity(["Plans/first.md"]));
    await waitFor(() => expect(runtime!.syncStatus?.syncFailure).toBeUndefined());
    expect(listSharingAccess).not.toHaveBeenCalled();
    status = { ...unsent, lastSyncedAtMs: 1_700_000_005_000 };
    act(() => emitActivity(["Plans/first.md"]));
    await waitFor(() =>
      expect(listSharingAccess.mock.calls.map(([request]) => request.lane)).toEqual(["granted"]),
    );
  });

  it("loads share proposals once when the workspace becomes ready", async () => {
    const { api } = setupBridge();
    const openSettings = vi.fn();
    const renderAt = (ready: boolean) =>
      hostElement(openSettings, { ready, workspaces: [WORKSPACE] });
    const view = render(renderAt(false));
    expect(api.listShareProposals).not.toHaveBeenCalled();

    view.rerender(renderAt(true));
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.listShareProposals).toHaveBeenCalled());
    expect(api.listShareProposals).toHaveBeenCalledTimes(1);
  });

  it("opens sync settings after reopening a paused home without a file sync time", async () => {
    setupBridge({
      cloudStatus: async () => ({ connected: true, settled: true, workspaceSynced: false }),
      getSyncStatus: async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        lastSyncedAtMs: null,
        syncPause: { atMs: 1, author: { kind: "person", personId: "self", self: true } },
      }),
    });
    renderHost(vi.fn(), { workspace: { ...WORKSPACE, sync: "paused" } });
    fireEvent.click(await screen.findByRole("button", { name: "Sync paused" }));
    expect(await screen.findByTestId("canvas-sync-sheet")).toBeTruthy();
  });

  it("retires an old list path before rereading a move and retries a failed lookup", async () => {
    const before = "Old/dataset.json";
    const after = "Moved/dataset.json";
    const files = (path: string) => ({
      files: [before, after].map((p) => ({
        path: p,
        kind: "file",
        ...(p === path
          ? { listChangesWaiting: { datasetId: "list", tableId: "stock", attention: false } }
          : {}),
      })),
    });
    let refuse: ((reason: Error) => void) | undefined;
    const listWorkspaceFiles = vi
      .fn()
      .mockResolvedValueOnce(files(before))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            refuse = reject;
          }),
      )
      .mockResolvedValue(files(after));
    const { emitActivity } = setupBridge({ listWorkspaceFiles });
    renderHost();
    const mark = within(await screen.findByTestId("sync-status"));
    const waiting = { name: "List changes waiting" };
    await mark.findByRole("button", waiting);
    act(() => emitActivity([before, after], { pathSetChanged: true }));
    expect(mark.queryByRole("button", waiting)).toBeNull();
    await waitFor(() => expect(refuse).toBeDefined());
    expect(mark.queryByRole("button", waiting)).toBeNull();
    await act(async () => refuse!(new Error("List unavailable")));
    expect(mark.queryByRole("button", waiting)).toBeNull();
    fireEvent.click(await mark.findByRole("button", { name: /check .*status/i }));
    fireEvent.click(await mark.findByRole("button", waiting));
    expect((await screen.findByTestId("canvas-file-modal")).textContent).toContain(after);
  });

  it("checks again when a missing list returns or its visibility changes", async () => {
    let queued = false;
    const { emitActivity } = setupBridge({
      listWorkspaceFiles: async () => ({
        files: queued
          ? [
              {
                path: "Stock/dataset.json",
                kind: "file",
                listChangesWaiting: { datasetId: "list", tableId: "stock", attention: false },
              },
            ]
          : [],
      }),
    });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    await waitFor(() => expect(mark.querySelector('[data-dot="synced"]')).toBeTruthy());
    queued = true;
    act(() => emitActivity(["Stock/dataset.json"], { pathSetChanged: false }));
    await within(mark).findByRole("button", { name: "List changes waiting" });
    queued = false;
    act(() => emitActivity([".dohc/visibility.toml"], { pathSetChanged: false }));
    expect(within(mark).queryByRole("button")).toBeNull();
    await waitFor(() => expect(mark.querySelector('[data-dot="synced"]')).toBeTruthy());
  });

  it.each([false, true])(
    "keeps a missing folder visible when list status cannot load (ready %s)",
    async (ready) => {
      setupBridge({
        getSyncStatus: async () => ({ ...SYNCED, workspaceFolderMissing: true }),
        listWorkspaceFiles: async () => {
          throw Error("Folder missing");
        },
      });
      renderHost(vi.fn(), { ready, statusReady: true });
      const mark = await screen.findByTestId("sync-status");
      await waitFor(() =>
        expect(mark.getAttribute("aria-label")).toMatch(/cannot find this workspace.s folder/i),
      );
    },
  );

  it("opens conflicts even when checking saved list edits fails", async () => {
    setupBridge({
      getSyncStatus: async () => ({ ...SYNCED, state: "conflict", conflictCount: 1 }),
      listWorkspaceFiles: async () => {
        throw Error("List unavailable");
      },
    });
    renderHost();
    const mark = within(await screen.findByTestId("sync-status"));
    fireEvent.click(await mark.findByRole("button", { name: "Conflict (1)" }));
    expect(await screen.findByTestId("conflict-review-dialog")).toBeTruthy();
  });

  it("shows a queued list on a cold canvas and drops its lookup on a same-home account switch", async () => {
    const listeners = new Set<(event: { phase: string }) => void>();
    let queued = true;
    setupBridge({
      onCloudSessionChanged: (listener: (event: { phase: string }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listWorkspaceFiles: async () => ({
        files: [
          {
            path: "Stock/dataset.json",
            kind: "file",
            ...(queued
              ? { listChangesWaiting: { datasetId: "list", tableId: "stock", attention: false } }
              : {}),
          },
        ],
      }),
    });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    await within(mark).findByRole("button", { name: "List changes waiting" });
    expect(mark.querySelector('[data-dot="synced"]')).toBeNull();
    queued = false;
    act(() => listeners.forEach((listener) => listener({ phase: "changing" })));
    expect(mark.textContent).not.toContain("List changes waiting");
    act(() => listeners.forEach((listener) => listener({ phase: "ready" })));
    await waitFor(() => expect(mark.querySelector('[data-dot="synced"]')).toBeTruthy());
  });

  it("says a list has changes to check when this computer kept one no server confirmed, and opens it", async () => {
    setupBridge({
      listWorkspaceFiles: async () => ({
        files: [
          {
            path: "Stock/dataset.json",
            kind: "file",
            listChangesWaiting: { datasetId: "list", tableId: "stock", attention: true },
          },
        ],
      }),
    });
    // Sync off for the home's files says nothing of a list that is on a server.
    renderHost(vi.fn(), { workspace: { ...WORKSPACE, sync: "paused" } });
    const mark = within(await screen.findByTestId("sync-status"));
    fireEvent.click(await mark.findByRole("button", { name: "Check list changes" }));
    expect((await screen.findByTestId("canvas-file-modal")).textContent).toContain(
      "Stock/dataset.json",
    );
  });

  it.each([
    [true, "Check list changes"],
    [false, "List changes waiting"],
  ])(
    "opens a list on a server from a home that has none (needs the person: %s)",
    async (attention, label) => {
      setupBridge({
        cloudStatus: async () => ({ connected: true, settled: true, workspaceSynced: false }),
        listWorkspaceFiles: async () => ({
          files: [
            {
              path: "Stock/dataset.json",
              kind: "file",
              listChangesWaiting: { datasetId: "list", tableId: "stock", attention },
            },
          ],
        }),
      });
      const { sync: _, ...unsynced } = WORKSPACE as typeof WORKSPACE & { sync?: string };
      renderHost(vi.fn(), { workspace: unsynced as typeof WORKSPACE });
      const mark = within(await screen.findByTestId("sync-status"));
      fireEvent.click(await mark.findByRole("button", { name: label }));
      expect((await screen.findByTestId("canvas-file-modal")).textContent).toContain(
        "Stock/dataset.json",
      );
    },
  );

  it("dismisses a recovered Stop and restore notice for this workspace and target", async () => {
    const target = { kind: "person", userId: "person-1" },
      dismissStopAndRestore = vi.fn(async () => undefined).mockRejectedValueOnce(Error("Busy"));
    setupBridge({
      onCollectionAutomationsChanged: () => () => {},
      pendingStopAndRestores: async () => [
        {
          target,
          label: "Ana",
          receipts: [],
          filesUndone: true,
          result: {
            status: "restored",
            restored: [],
            review: [],
            runsUndone: 1,
            runsLeft: 0,
            keptFields: [],
            fieldsMissing: 0,
            runChangesKept: 0,
            wroteAutomations: true,
            sendsMessages: false,
            unfinished: { step: "runs", message: "Resolve the conflict." },
          },
        },
      ],
      dismissStopAndRestore,
    });
    renderHost();
    await screen.findByText("dohc has not finished undoing runs.");
    fireEvent.click(screen.getByRole("button", { name: /Notices/u }));
    const dialog = await screen.findByRole("dialog", { name: "Notices" });
    const row = (
      await within(dialog).findByText("dohc has not finished undoing runs.")
    ).closest<HTMLElement>("[data-notice-row]")!;
    fireEvent.click(within(row).getByRole("button", { name: "Dismiss notice" }));
    const expected = { workspaceId: WORKSPACE.workspaceId, target };
    expect(dismissStopAndRestore).toHaveBeenCalledExactlyOnceWith(expected);
    const failed = (
      await within(dialog).findByText(/could not dismiss Stop and restore progress/u)
    ).closest<HTMLElement>("[data-notice-row]")!;
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(dismissStopAndRestore).toHaveBeenNthCalledWith(2, expected));
  });
  it("keeps the conflict announcement stable across later sync passes", async () => {
    setupBridge({
      getSyncStatus: async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        state: "conflict",
        conflictCount: 1,
      }),
    });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    await waitFor(() => expect(mark.dataset.state).toBe("conflict"));
    expect(mark.getAttribute("aria-label")).toBe("Conflict (1)");
  });

  it("keeps a previous sync from confirming waiting updates and offers recovery until they clear", async () => {
    const filesOnly: SyncStatusResult = {
      ...SYNCED,
      ownerLiveDelivery: "retrying",
      ownerLiveDeliveryReason: "live-hosting-unavailable",
    };
    let status: SyncStatusResult = { ...filesOnly, collectionsWaitingForSync: "sync" };
    const { emitActivity } = setupBridge({ getSyncStatus: async () => status });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    await waitFor(() => expect(mark.dataset.state).not.toBe("unknown"));
    expect(mark.querySelector('[data-dot="synced"]')).toBeNull();
    expect(mark.title).toMatch(/list updates/i);
    fireEvent.click(within(mark).getByRole("button"));
    expect(await screen.findByRole("button", { name: "Pause sync" })).toBeTruthy();
    const dialog = screen.getByRole("dialog", { name: "Notices" });
    const row = within(dialog)
      .getByRole("button", { name: "Pause sync" })
      .closest<HTMLElement>("[data-notice-row]")!;
    fireEvent.click(within(row).getByRole("button", { name: "Dismiss notice" }));
    expect(screen.queryByRole("button", { name: "Pause sync" })).toBeNull();
    fireEvent.click(within(mark).getByRole("button"));
    expect(await screen.findByRole("button", { name: "Pause sync" })).toBeTruthy();

    status = { ...filesOnly, ownerPendingShare: ["Notes.md"] };
    act(() => emitActivity(["Notes.md"]));
    await waitFor(() => expect(mark.title).toMatch(/page/i));
    expect(mark.querySelector('[data-dot="synced"]')).toBeNull();

    status = filesOnly;
    act(() => emitActivity(["Notes.md"]));
    await waitFor(() => expect(mark.querySelector('[data-dot="synced"]')).toBeTruthy());
    expect(mark.getAttribute("aria-label")).toMatch(/Files synced as of/);
    expect(screen.getByTestId("owner-live-delivery-status").getAttribute("aria-label")).toBe(
      "Live editing unavailable",
    );
  });

  // Files dropped into a synced home upload without a pass, so the state stays "synced".
  it.each(["syncing", "synced"] as const)(
    "counts an upload while %s, unannounced",
    async (state) => {
      setupBridge({
        getSyncStatus: async (): Promise<SyncStatusResult> => ({
          ...SYNCED,
          state,
          uploadedChangeCount: 1500,
        }),
      });
      renderHost();
      const mark = await screen.findByTestId("sync-status");
      const count = await within(mark).findByTestId("sync-upload-count");
      expect(count.textContent).toBe("1,500 changes sent");
      expect(count.getAttribute("aria-hidden")).toBe("true");
      expect(within(mark).getByText("Uploading…").className).not.toBe("sr-only");
      expect(mark.querySelector('[data-dot="synced"]')).toBeNull();
    },
  );

  it("retries from the offline mark without treating the previous sync as current", async () => {
    const retryCloudSync = vi.fn(async () => SYNCED);
    setupBridge({
      retryCloudSync,
      getSyncStatus: async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        state: "sync-failed",
        syncFailure: { cause: "server-unreachable", detail: "Offline", sinceMs: 123, attempts: 1 },
      }),
    });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    fireEvent.click(await within(mark).findByRole("button", { name: /try sync again/i }));
    expect(retryCloudSync).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      reason: "person",
    });
    expect(mark.title).toMatch(/last file sync/i);
    expect(mark.title).toContain("You can keep working");
    expect(mark.querySelector('[data-dot="attention"]')).toBeNull();
    expect(mark.querySelector('[data-dot="synced"]')).toBeNull();
  });

  it("offers the local save first while the server is unreachable", async () => {
    const retryCloudSync = vi.fn(async () => SYNCED);
    setupBridge({
      retryCloudSync,
      getSyncStatus: async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        state: "sync-failed",
        syncFailure: { cause: "server-unreachable", detail: "Offline", sinceMs: 123, attempts: 1 },
      }),
    });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    await within(mark).findByRole("button", { name: /try sync again/i });
    act(() =>
      reportTextSave(WORKSPACE.workspaceId, "Stock.txt", {
        cause: new Error("Disk full"),
        retry: () => true,
      }),
    );
    fireEvent.click(await within(mark).findByRole("button", { name: "Could not save 1 file" }));
    const notices = await screen.findByRole("dialog", { name: "Notices" });
    expect(notices.textContent).toContain("Stock.txt");
    const row = within(notices)
      .getByText("Could not save Stock.txt")
      .closest<HTMLElement>("[data-notice-row]")!;
    fireEvent.click(within(row).getByRole("button", { name: "Dismiss notice" }));
    expect(notices.textContent).not.toContain("Stock.txt");
    fireEvent.click(within(mark).getByRole("button"));
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Notices" }).textContent).toContain("Stock.txt"),
    );
    expect(retryCloudSync).not.toHaveBeenCalled();
    act(() => reportTextSave(WORKSPACE.workspaceId, "Stock.txt", null, "saved"));
    expect(mark.title).toMatch(/server unreachable/i);
    expect(mark.querySelector('[data-dot="synced"]')).toBeNull();
  });

  it("withdraws file confirmation after a failed status read and retries from the mark", async () => {
    const getSyncStatus = vi.fn(async () => SYNCED);
    const { emitActivity } = setupBridge({ getSyncStatus });
    renderHost();
    const mark = await screen.findByTestId("sync-status");
    await waitFor(() => expect(mark.querySelector('[data-dot="synced"]')).toBeTruthy());
    getSyncStatus.mockRejectedValueOnce(new Error("status read failed"));
    act(() => emitActivity([]));
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(2));
    expect(mark.querySelector('[data-dot="synced"]')).toBeNull();
    fireEvent.click(within(mark).getByRole("button", { name: /check sync/i }));
    await waitFor(() => expect(mark.querySelector('[data-dot="synced"]')).toBeTruthy());
  });

  it("refreshes both syncStatus and cloudStatus when pausing sync from a waiting-Collection notice", async () => {
    const cloudStopSync = vi.fn(async () => ({
      workspaceId: WORKSPACE.workspaceId,
      status: {
        ...SYNCED,
        syncPause: { atMs: 1, author: { kind: "person", personId: "self", self: true } },
      },
    }));
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        collectionsWaitingForSync: "sync",
      })),
      cloudStopSync,
    });
    renderHost();
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.cloudStatus).toHaveBeenCalledTimes(1));

    const toggle = await screen.findByTestId("notice-center-toggle");
    fireEvent.click(toggle);
    const pauseButton = await screen.findByRole("button", { name: "Pause sync" });
    fireEvent.click(pauseButton);

    await waitFor(() => expect(cloudStopSync).toHaveBeenCalledOnce());
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.cloudStatus).toHaveBeenCalledTimes(2));
  });

  it("keeps one runtime and one menu subscription through an unchanged poll and canvas saves", async () => {
    const { api, emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({ ...SYNCED })),
    });
    const runtimes: CanvasRuntimeHandle[] = [];
    renderHost(vi.fn(), { onRuntime: (runtime) => runtimes.push(runtime) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(runtimes.at(-1)?.syncStatus).not.toBeNull());
    await act(async () => new Promise((done) => setTimeout(done, 50)));
    const settled = runtimes.at(-1);
    const renders = runtimes.length;

    // A canvas card autosaves with no home file open: nothing here repaints.
    act(() => emitActivity(["notes.md"]));
    expect(runtimes.length).toBe(renders);
    // Its coalesced status read answers the same status.
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(2));
    await act(async () => new Promise((done) => setTimeout(done, 50)));
    expect(runtimes.at(-1)).toBe(settled);
    expect(api.onMenuCommand).toHaveBeenCalledTimes(1);
  });
  it("reads the open Files list again when a file is recreated without a path-set change", async () => {
    const { api, emitActivity } = setupBridge();
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openHomeFiles());
    await screen.findByTestId("canvas-home-files-modal");
    await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalled());
    const reads = vi.mocked(api.listWorkspaceFiles as () => unknown).mock.calls.length;

    // Deleted and recreated between engine scans: the path set looks unchanged.
    act(() => emitActivity(["recreated.md"], { pathSetChanged: false }));
    await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(reads + 1));
  });

  it("refreshes the open home file when its path is touched without a path-set change", async () => {
    const { api, emitActivity } = setupBridge();
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openHomeFile("recreated.md"));
    await screen.findByTestId("canvas-file-modal");
    const before = fileModalRevisions.at(-1)!;

    act(() => emitActivity(["recreated.md"], { pathSetChanged: false }));
    await waitFor(() => expect(fileModalRevisions.at(-1)).toBe(before + 1));
  });

  it("keeps a home page read-only while its live edits are paused, and editable once they send", async () => {
    let status: SyncStatusResult = { ...SYNCED, ownerLivePausedPaths: ["notes.md"] };
    const { api, emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async () => status),
      ...pageBridge("# Notes\n\nPlan.\n").overrides,
      retryOwnerLiveQuarantine: vi.fn(async () => undefined),
      stopOwnerLiveDocument: vi.fn(async () => ({ keptEdits: "kept" as const })),
      saveOwnerLiveRecoveryCopy: vi.fn(async () => RECOVERY_COPY),
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    act(() => runtime!.openHomeFile("notes.md"));
    const chip = () => screen.getByTestId("markdown-save-state");
    const editable = () => screen.getByTestId("markdown-editor").getAttribute("contenteditable");

    // Too many edits wait to reach the server: they end by themselves.
    await waitFor(() => expect(chip().getAttribute("title")).toBe(LIVE_EDITS_WAITING_REASON));
    expect(chip().dataset.state).toBe("read-only");
    expect(editable()).toBe("false");
    expect(screen.queryByTestId("markdown-save-state-action")).toBeNull();

    // The server refused the note's edits and holds them.
    const other = quarantine({ path: "draft.md", objectId: "object-2", incident: "incident-2" });
    status = { ...SYNCED, ownerLiveQuarantines: [quarantine(), other] };
    act(() => emitActivity([]));
    await waitFor(() => expect(chip().getAttribute("title")).toBe(LIVE_EDITING_PAUSED_REASON));
    // The open page can retry just its own edits.
    const retry = screen.getByTestId("markdown-save-state-action");
    expect(retry.textContent).toBe("Try again");
    fireEvent.click(retry);
    expect(api.retryOwnerLiveQuarantine).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE.workspaceId,
      objectId: "object-1",
      incident: "incident-1",
    });
    status = { ...SYNCED, ownerLiveQuarantines: [quarantine({ recovery: "retrying" }), other] };
    act(() => emitActivity([]));
    await waitFor(() => expect(screen.queryByTestId("markdown-save-state-action")).toBeNull());
    expect(editable()).toBe("false");
    status = { ...SYNCED, ownerLiveQuarantines: [quarantine(), other] };
    act(() => emitActivity([]));
    await screen.findByTestId("markdown-save-state-action");
    // Its Notice's Try again sends the kept edits again.
    fireEvent.click(await screen.findByTestId("owner-live-refused-edits-toast-action"));
    await waitFor(() => expect(api.retryOwnerLiveQuarantine).toHaveBeenCalledTimes(3));
    expect(api.retryOwnerLiveQuarantine).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      objectId: "object-2",
      incident: "incident-2",
    });
    await waitFor(() =>
      expect(api.retryOwnerLiveQuarantine).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        objectId: "object-1",
        incident: "incident-1",
      }),
    );

    // A Stop that took them could not write the file: Try again writes them again.
    status = {
      ...SYNCED,
      ownerLiveQuarantines: [quarantine({ recovery: "not-written", incident: "release:object-1" })],
    };
    act(() => emitActivity([]));
    fireEvent.click(await screen.findByTestId("owner-live-unwritten-edits-toast-action"));
    await waitFor(() =>
      expect(api.stopOwnerLiveDocument).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        path: "notes.md",
        again: { objectId: "object-1", recovery: "not-written" },
      }),
    );

    // Only a copy can keep them: Save a copy says where it is.
    status = {
      ...SYNCED,
      ownerLiveQuarantines: [
        quarantine({ recovery: "cannot-write", incident: "release:object-1" }),
      ],
    };
    act(() => emitActivity([]));
    await waitFor(() =>
      expect(screen.getByTestId("owner-live-unwritten-edits-toast-action").textContent).toBe(
        "Save a copy",
      ),
    );
    fireEvent.click(screen.getByTestId("owner-live-unwritten-edits-toast-action"));
    expect(
      await screen.findByText("Saved a recovery copy of notes.md in the workspace folder."),
    ).toBeTruthy();
    expect(api.saveOwnerLiveRecoveryCopy).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      path: "notes.md",
      incident: "release:object-1",
    });

    // Kept edits set aside by a restore hold none of the note's current edits.
    status = { ...SYNCED, ownerLiveQuarantines: [quarantine({ saveOnly: true })] };
    act(() => emitActivity([]));
    await waitFor(() => expect(editable()).toBe("true"));
    expect(screen.queryByTestId("markdown-save-state")?.dataset.state).not.toBe("read-only");
  });

  it("runs a kept edits step once for a quick second click on its toast", async () => {
    const row = quarantine({ incident: "release:object-1", recovery: "cannot-write" });
    let status: SyncStatusResult = { ...SYNCED, ownerLiveQuarantines: [row] };
    let saved: () => void = () => undefined;
    // The first save ends the kept edits, so a second one finds none.
    const saveOwnerLiveRecoveryCopy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            saved = () => resolve(RECOVERY_COPY);
          }),
      )
      .mockRejectedValue(new Error("dohc has no kept edits for this file."));
    const stopOwnerLiveDocument = vi.fn(() => new Promise(() => undefined));
    const { emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async () => status),
      saveOwnerLiveRecoveryCopy,
      stopOwnerLiveDocument,
    });
    renderHost(vi.fn());
    const action = () => screen.getByTestId("owner-live-unwritten-edits-toast-action");
    await waitFor(() => expect(action().textContent).toBe("Save a copy"));

    fireEvent.click(action());
    fireEvent.click(action());
    expect(saveOwnerLiveRecoveryCopy).toHaveBeenCalledTimes(1);
    // The copy is saved, and the status read after it no longer lists the page.
    status = SYNCED;
    act(() => saved());
    expect(
      await screen.findByText("Saved a recovery copy of notes.md in the workspace folder."),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByTestId("owner-live-unwritten-edits-toast-action")).toBeNull(),
    );
    expect(saveOwnerLiveRecoveryCopy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/could not save a copy/)).toBeNull();

    // Try again, too, writes the kept edits once.
    status = { ...SYNCED, ownerLiveQuarantines: [{ ...row, recovery: "not-written" }] };
    act(() => emitActivity([]));
    await waitFor(() => expect(action().textContent).toBe("Try again"));
    fireEvent.click(action());
    fireEvent.click(action());
    await waitFor(() => expect(stopOwnerLiveDocument).toHaveBeenCalled());
    expect(stopOwnerLiveDocument).toHaveBeenCalledTimes(1);
  });

  it("drops another step's click on the same page while the first step runs", async () => {
    const row = quarantine({ incident: "release:object-1", recovery: "not-written" });
    let status: SyncStatusResult = { ...SYNCED, ownerLiveQuarantines: [row] };
    let wrote: () => void = () => undefined;
    const stopOwnerLiveDocument = vi.fn(
      () => new Promise((resolve) => (wrote = () => resolve({ keptEdits: "ended" }))),
    );
    const saveOwnerLiveRecoveryCopy = vi.fn(async () => RECOVERY_COPY);
    const { emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async () => status),
      stopOwnerLiveDocument,
      saveOwnerLiveRecoveryCopy,
    });
    renderHost(vi.fn());
    const action = () => screen.getByTestId("owner-live-unwritten-edits-toast-action");
    await waitFor(() => expect(action().textContent).toBe("Try again"));

    // Try again writes the kept edits; Save a copy of the same edits waits.
    fireEvent.click(action());
    expect(stopOwnerLiveDocument).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    fireEvent.click(await screen.findByRole("button", { name: "Save a copy" }));
    expect(saveOwnerLiveRecoveryCopy).not.toHaveBeenCalled();

    // The write ends the kept edits, and the next status no longer lists them.
    status = SYNCED;
    act(() => wrote());
    await waitFor(() =>
      expect(screen.queryByTestId("owner-live-unwritten-edits-toast-action")).toBeNull(),
    );
    act(() => emitActivity([]));
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(saveOwnerLiveRecoveryCopy).not.toHaveBeenCalled();
    expect(screen.queryByText(/could not save a copy/)).toBeNull();
  });

  it("runs a step on another page while the first step runs", async () => {
    // Stop can reach only the page whose edits this computer keeps.
    const kept = quarantine({
      objectId: "object-2",
      path: "plan.md",
      incident: "release:object-2",
    });
    const copied = quarantine({
      storedOn: "server",
      incident: "release:object-1",
      recovery: "copied",
    });
    const retryOwnerLiveQuarantine = vi.fn(() => new Promise(() => undefined));
    const stopOwnerLiveDocument = vi.fn(() => new Promise(() => undefined));
    let runtime: CanvasRuntimeHandle | undefined;
    setupBridge({
      ...agentChangeBridge(),
      getSyncStatus: vi.fn(async () => ({ ...SYNCED, ownerLiveQuarantines: [kept, copied] })),
      retryOwnerLiveQuarantine,
      stopOwnerLiveDocument,
    });
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await screen.findByTestId("owner-live-refused-edits-toast-action");

    // Stop for plan.md runs; notes.md's own Try again still runs.
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    fireEvent.click(await screen.findByRole("button", { name: "Stop live editing" }));
    expect(stopOwnerLiveDocument).toHaveBeenCalledTimes(1);
    act(() => runtime!.openHomeFile("notes.md"));
    const tryAgain = await screen.findByTestId("markdown-save-state-action");
    expect(tryAgain.textContent).toBe("Try again");
    fireEvent.click(tryAgain);
    expect(retryOwnerLiveQuarantine).toHaveBeenCalledWith(
      expect.objectContaining({ objectId: "object-1" }),
    );
  });

  it("shows a step as working, says when it takes long, and puts its result in that note's place", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const row = quarantine({ incident: "release:object-1", recovery: "not-written" });
      let status: SyncStatusResult = { ...SYNCED, ownerLiveQuarantines: [row] };
      let wrote: () => void = () => undefined;
      const stopOwnerLiveDocument = vi.fn(
        () => new Promise((resolve) => (wrote = () => resolve({ keptEdits: "recovered" }))),
      );
      setupBridge({ getSyncStatus: vi.fn(async () => status), stopOwnerLiveDocument });
      renderHost(vi.fn());
      const action = () => screen.getByTestId("owner-live-unwritten-edits-toast-action");
      await waitFor(() => expect(action().textContent).toBe("Try again"));

      // While it runs, the step reads as working and the Notice's other step waits.
      fireEvent.click(action());
      await waitFor(() => expect(action().textContent).toBe("Working…"));
      expect(action()).toHaveProperty("disabled", true);
      fireEvent.click(await screen.findByTestId("notice-center-toggle"));
      expect(screen.getByRole("button", { name: "Save a copy" })).toHaveProperty("disabled", true);

      const slow =
        'Writing your kept edits to "notes.md" is taking longer than usual. dohc is still working on it and will show the result here.';
      await act(async () => void (await vi.advanceTimersByTimeAsync(29_000)));
      expect(screen.queryAllByText(slow)).toHaveLength(0);
      await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
      await waitFor(() => expect(screen.queryAllByText(slow).length).toBeGreaterThan(0));

      status = SYNCED;
      act(() => wrote());
      await waitFor(() =>
        expect(
          screen.queryAllByText('Wrote your kept edits to "notes.md".').length,
        ).toBeGreaterThan(0),
      );
      expect(screen.queryAllByText(slow)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Notices open on a step pressed there, and says nothing was written when the edits stay kept", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const row = quarantine({ incident: "release:object-1", recovery: "not-written" });
      let answer: (value: { keptEdits: "kept" }) => void = () => undefined;
      const stopOwnerLiveDocument = vi.fn(
        () => new Promise<{ keptEdits: "kept" }>((resolve) => (answer = resolve)),
      );
      setupBridge({
        getSyncStatus: vi.fn(async () => ({ ...SYNCED, ownerLiveQuarantines: [row] })),
        stopOwnerLiveDocument,
      });
      renderHost(vi.fn());
      await screen.findByTestId("owner-live-unwritten-edits-toast-action");
      fireEvent.click(await screen.findByTestId("notice-center-toggle"));
      const keptRow = () =>
        within(screen.getByRole("dialog", { name: "Notices" }))
          .getByText(/could not put your kept edits in the file/)
          .closest<HTMLElement>("[data-notice-row]")!;
      fireEvent.click(within(keptRow()).getByRole("button", { name: "Try again" }));
      expect(stopOwnerLiveDocument).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(within(keptRow()).getByRole("button", { name: "Working…" })).toHaveProperty(
          "disabled",
          true,
        ),
      );

      // A step that may run on this computer alone does not say it waits for the server.
      const slow =
        'Writing your kept edits to "notes.md" is taking longer than usual. dohc is still working on it and will show the result here.';
      await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
      await waitFor(() => expect(screen.queryAllByText(slow).length).toBeGreaterThan(0));

      // The answer says the edits stayed kept, so nothing claims they were written.
      act(() => answer({ keptEdits: "kept" }));
      await waitFor(() => expect(screen.queryAllByText(slow)).toHaveLength(0));
      expect(screen.queryAllByText(/Wrote your kept edits/)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a page's own Try again as working while a Notice's step runs on that page", async () => {
    const row = quarantine({ incident: "release:object-1" });
    const retryOwnerLiveQuarantine = vi.fn(() => new Promise(() => undefined));
    let runtime: CanvasRuntimeHandle | undefined;
    setupBridge({
      ...agentChangeBridge(),
      getSyncStatus: vi.fn(async () => ({ ...SYNCED, ownerLiveQuarantines: [row] })),
      retryOwnerLiveQuarantine,
    });
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    fireEvent.click(await screen.findByTestId("owner-live-refused-edits-toast-action"));
    expect(retryOwnerLiveQuarantine).toHaveBeenCalledTimes(1);

    act(() => runtime!.openHomeFile("notes.md"));
    const tryAgain = await screen.findByTestId("markdown-save-state-action");
    await waitFor(() => expect(tryAgain.textContent).toBe("Working…"));
    expect(tryAgain).toHaveProperty("disabled", true);
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    expect(screen.getByRole("button", { name: "Stop live editing" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("drops a step's click until a status read started after the step is answered", async () => {
    const row = quarantine({ incident: "release:object-1", recovery: "cannot-write" });
    const status: SyncStatusResult = { ...SYNCED, ownerLiveQuarantines: [row] };
    // Reads answer only when the test says so, the first one at once.
    const answers: ((value: SyncStatusResult) => void)[] = [];
    const getSyncStatus = vi.fn(() => {
      if (getSyncStatus.mock.calls.length === 1) return Promise.resolve(status);
      return new Promise<SyncStatusResult>((resolve) => answers.push(resolve));
    });
    const saveOwnerLiveRecoveryCopy = vi.fn(async () => ({
      ...RECOVERY_COPY,
      keptEdits: "kept" as const,
    }));
    const { emitActivity } = setupBridge({ getSyncStatus, saveOwnerLiveRecoveryCopy });
    renderHost(vi.fn());
    const action = () => screen.getByTestId("owner-live-unwritten-edits-toast-action");
    await waitFor(() => expect(action().textContent).toBe("Save a copy"));

    fireEvent.click(action());
    // The step's own read starts, then a newer read takes its place.
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(2));
    act(() => emitActivity([]));
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalledTimes(3));
    // The step's read answers, but only the newer read's answer is used.
    await act(async () => answers[0]!(status));
    expect(
      await screen.findByText(/Saved a recovery copy of notes\.md in the workspace folder\./),
    ).toBeTruthy();
    fireEvent.click(action());
    expect(saveOwnerLiveRecoveryCopy).toHaveBeenCalledTimes(1);

    // Once that read is answered, the step can run again.
    await act(async () => answers[1]!(status));
    fireEvent.click(action());
    await waitFor(() => expect(saveOwnerLiveRecoveryCopy).toHaveBeenCalledTimes(2));
  });

  it("drops a live editing step's failure that lands after a switch to another home", async () => {
    const other: WorkspaceSummary = {
      workspaceId: "ws-canvas-2",
      rootPath: "/tmp/other",
      kind: "personal",
      mode: "local-first",
    };
    const row = quarantine();
    let fail: (error: Error) => void = () => undefined;
    const retryOwnerLiveQuarantine = vi.fn(
      () => new Promise((_, reject) => (fail = reject as (error: Error) => void)),
    );
    setupBridge({
      getSyncStatus: vi.fn(async ({ workspaceId }: { workspaceId: string }) =>
        workspaceId === WORKSPACE.workspaceId ? { ...SYNCED, ownerLiveQuarantines: [row] } : SYNCED,
      ),
      retryOwnerLiveQuarantine,
    });
    const openCanvasSettings = vi.fn();
    const host = (workspace: WorkspaceSummary) =>
      hostElement(openCanvasSettings, { workspace, workspaces: [WORKSPACE, other] });
    const view = render(host(WORKSPACE));
    const action = () => screen.getByTestId("owner-live-refused-edits-toast-action");
    await waitFor(() => expect(action().textContent).toBe("Try again"));
    fireEvent.click(action());
    await waitFor(() => expect(retryOwnerLiveQuarantine).toHaveBeenCalledTimes(1));

    // Unlike CanvasShell's keyed host, this host stays mounted across the
    // switch so the test exercises the step's own workspace check.
    view.rerender(host(other));
    await waitFor(() =>
      expect(screen.queryByTestId("owner-live-refused-edits-toast-action")).toBeNull(),
    );
    await act(async () => fail(new Error("server refused")));
    await act(async () => undefined);
    expect(screen.queryByText(/could not start live editing for "notes\.md"/)).toBeNull();
  });

  it("hands open pages the same paused list when a status read changes nothing about it", async () => {
    let status: SyncStatusResult = { ...SYNCED, ownerLivePausedPaths: ["notes.md"] };
    const { api, emitActivity } = setupBridge({ getSyncStatus: vi.fn(async () => status) });
    const seen: (FileViewHost | null)[] = [];
    function Probe() {
      seen.push(useFileViewHost(WORKSPACE.workspaceId));
      return null;
    }
    renderHost(vi.fn(), { desk: <Probe /> });
    await waitFor(() => expect(seen.at(-1)?.liveEditingPaused.get("notes.md")).toBe("full"));
    const first = seen.at(-1);

    status = { ...status, lastSyncedAtMs: SYNCED.lastSyncedAtMs! + 1, pendingChangeCount: 2 };
    act(() => emitActivity([]));
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(seen.at(-1)).toBe(first);
  });

  it("says in the Share dialog which open pages are not sent yet", async () => {
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async () => ({ ...SYNCED, notSentWhileOpen: ["notes.md"] })),
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openSharePath("notes.md"));
    expect(await screen.findByTestId("share-not-sent")).toBeTruthy();
  });

  it("marks an open page a share shows as not sent yet", async () => {
    const page = pageBridge("# Notes\n\nPlan.\n");
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async () => ({ ...SYNCED, pendingShareWhileOpen: ["notes.md"] })),
      ...page.overrides,
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openHomeFile("notes.md"));
    await screen.findByTestId("markdown-editor");
    act(() => page.saved());
    await waitFor(() =>
      expect(screen.getByTestId("markdown-save-state").dataset.state).toBe("pending-share"),
    );
  });

  it("offers Try again, not Edit anyway, on a page capture holds", async () => {
    const hold: CaptureFileHold = {
      workspaceId: WORKSPACE.workspaceId,
      sourceVersionId: "main",
      objectId: "object-1",
      path: "notes.md",
      observedSha256: "a".repeat(64),
      observedSize: LOSSY_NOTES.length,
      reason: "ydoc-resolution-not-representable",
      observedAtMs: 1_700_000_000_000,
      attemptCount: 1,
      retryRequested: false,
    };
    const retryHeldCapture = vi.fn(async () => ({
      deferredWrites: [],
      settled: true,
      running: false,
      degraded: false,
      retried: true,
      heldFiles: [],
    }));
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async () => ({ ...SYNCED, heldFiles: [hold] })),
      retryHeldCapture,
      ...pageBridge(LOSSY_NOTES).overrides,
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openHomeFile("notes.md"));
    const notice = await screen.findByTestId("engine-may-hold-document-notice");
    expect(screen.queryByTestId("lossy-note-edit-anyway")).toBeNull();
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(retryHeldCapture).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        path: "notes.md",
      }),
    );
  });
  it("opens a section link from a page at that section", async () => {
    const texts: Record<string, string> = {
      "a.md": "See [[b#Plan]] next.\n",
      "b.md": "# B\n\nIntro, see [[#Plan]].\n\n## Plan\n\nSteps.\n",
    };
    setupBridge({
      listWorkspaceFiles: vi.fn(async () => ({
        files: [
          { path: "a.md", kind: "file" },
          { path: "b.md", kind: "file" },
        ],
        folders: [],
      })),
      readWorkspaceText: vi.fn(async ({ path }: { path: string }) => ({
        text: texts[path] ?? "",
        truncated: false,
        contentHash: "a".repeat(64),
      })),
      openEngineYDocSession: vi.fn(async ({ path }: { path: string }) => ({
        available: true,
        initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc(texts[path] ?? "")),
        lineageGeneration: 1,
      })),
      applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true })),
      closeEngineYDocSession: vi.fn(async () => undefined),
      // The engine hands back the words after `#` as written.
      linksResolve: vi.fn(async () => ({
        results: [{ path: "b.md", create: "b.md", fragment: "Plan" }],
      })),
    });
    const scrolled: string[] = [];
    recordScrolls((element) => scrolled.push(element.textContent ?? ""));
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(runtime).toBeDefined());

    const follow = async (target: string) => {
      const link = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(`[data-wikilink-target="${target}"]`);
        expect(found).not.toBeNull();
        return found!;
      });
      // jsdom can't place a pointer, so hand the editor the click ProseMirror
      // would after finding where it landed.
      const { view } = (link.closest(".ProseMirror") as HTMLElement & { editor: Editor }).editor;
      act(() => {
        const event = new MouseEvent("click", { bubbles: true });
        link.dispatchEvent(event);
        view.someProp("handleClick", (handle) => handle(view, view.posAtDOM(link, 0), event));
      });
    };
    act(() => runtime!.openHomeFile("a.md"));
    await follow("b#Plan");
    await screen.findByText("Steps.");
    await waitFor(() => expect(scrolled).toContain("Plan"));

    // The page's own link to that section, right after opening there, lands too.
    scrolled.length = 0;
    await follow("#Plan");
    await waitFor(() => expect(scrolled).toContain("Plan"));
  });
  it("marks an agent's latest change on an open page, and opens that change in History", async () => {
    const { api } = setupBridge(agentChangeBridge());
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openHomeFile("notes.md"));
    const mark = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".dohc-change-mark");
      expect(found).not.toBeNull();
      return found!;
    });
    fireEvent.click(mark);
    fireEvent.click(await screen.findByTestId("editor-change-mark-open-diff"));
    const history = await screen.findByTestId("canvas-home-history-modal");
    expect(within(history).getByRole("heading", { name: "History change" })).toBeTruthy();
    await waitFor(() =>
      expect(api.readEngineMoment).toHaveBeenCalledWith(
        expect.objectContaining({ momentId: "m-1" }),
      ),
    );
  });
  it.each(["addGuest", "retiredOperation"])(
    "opens the relevant readable List for %s from Collection History",
    async (operation) => {
      fileModalFocus.length = 0;
      const datasetId = "00000000-0000-4000-8000-000000000001";
      const datasetPath = "Budget/dataset.json";
      const dataset = {
        datasetId,
        datasetPath,
        name: "Budget",
        tables: [
          { tableId: "hidden", name: "Hidden" },
          { tableId: "venues", name: "Venues" },
          { tableId: "guests", name: "Guests" },
        ],
        operations: [
          { name: "listVenues", tableId: "venues", kind: "read", readOnly: true },
          { name: "listGuests", tableId: "guests", kind: "read", readOnly: true },
          { name: "addGuest", label: "Add guest", tableId: "guests", kind: "create" },
        ],
      };
      const archived = {
        ...dataset,
        datasetId: "00000000-0000-4000-8000-000000000002",
        datasetPath: "Archive/dataset.json",
        name: "Archive",
        archived: true,
      };
      const unreadable = {
        ...dataset,
        datasetId: "00000000-0000-4000-8000-000000000003",
        name: "Hidden",
        datasetPath: "Hidden/dataset.json",
        operations: dataset.operations.filter((op) => op.kind !== "read"),
      };
      const read = vi.fn(async ({ action, after }: { action: string; after?: string }) => {
        if (action !== "list") return new Promise(() => {});
        return after
          ? { kind: "list", datasets: [dataset], nextCursor: null }
          : {
              kind: "list",
              datasets: [archived, unreadable],
              nextCursor: "next",
            };
      });
      const { api } = setupBridge({
        dataset: read,
        listHistory: vi.fn(async () => ({
          status: "ready",
          workspaceId: WORKSPACE.workspaceId,
          versionId: "main",
          nextCursor: null,
          entries: [dataset, archived, unreadable].map(({ datasetId, name }) => ({
            kind: "collection",
            datasetId,
            name,
            sortAtMs: 90,
            change: {
              revision: 2,
              operation,
              callerReference: null,
              recordedAtMs: 90,
              approvedRevisionHash: "a".repeat(64),
              changesetBytes: 1,
              attachmentCount: 0,
            },
          })),
          unavailableSources: [],
          omittedSources: 0,
          completeness: "complete",
        })),
      });
      let runtime: CanvasRuntimeHandle | undefined;
      renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
      await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalled());
      act(() => runtime!.openHomeHistory());
      const history = await screen.findByTestId("canvas-home-history-modal");
      const link = await within(history).findByRole("button", {
        name: "Open Collection History for Budget",
      });
      if (operation === "addGuest")
        expect(within(history).getAllByText("Add guest")).toHaveLength(3);
      expect(within(history).getAllByTestId("history-collection-open")).toHaveLength(1);
      fireEvent.click(link);
      await waitFor(() =>
        expect(read).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "describe",
            datasetPath,
            expectedDatasetId: datasetId,
          }),
        ),
      );
      expect(fileModalFocus).toContainEqual(
        expect.objectContaining({
          tableId: operation === "addGuest" ? "guests" : "venues",
          history: expect.objectContaining({ datasetId }),
        }),
      );
      expect(screen.queryByTestId("canvas-home-history-modal")).toBeNull();
    },
  );
  it.each([
    ["offers", SYNCED, true],
    ["offers no", { ...SYNCED, historyCaptureFailed: true }, false],
  ])(
    "%s Undo run in History for an agent run's changes while History records",
    async (_, status, offered) => {
      const run = {
        kind: "agent",
        agentId: "agent-1",
        onBehalfOf: "person-1",
        agentRunId: "run-1",
      };
      const moment = (id: string, path: string, order: number) => ({
        kind: "file",
        moment: {
          id,
          versionId: "main",
          path,
          recordedAtMs: Date.now() - order * 1_000,
          operation: "write",
          origin: "api",
          momentOrder: 100 - order,
          authors: [run],
          agentAuthorName: "Nova",
        },
      });
      const planUndoAgentRun = vi.fn(() => new Promise(() => undefined));
      const { api } = setupBridge({
        getSyncStatus: vi.fn(async () => status),
        listHistory: vi.fn(async () => ({
          status: "ready",
          workspaceId: WORKSPACE.workspaceId,
          versionId: "main",
          entries: [moment("m-2", "notes/b.md", 1), moment("m-1", "notes/a.md", 2)],
          nextCursor: null,
          unavailableSources: [],
          omittedSources: 0,
          completeness: "complete",
        })),
        planUndoAgentRun,
      });
      let runtime: CanvasRuntimeHandle | undefined;
      renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
      await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalled());

      act(() => runtime!.openHomeHistory());
      const history = await screen.findByTestId("canvas-home-history-modal");
      fireEvent.click(await within(history).findByTestId("engine-moment-group-toggle"));
      if (!offered) {
        expect(within(history).queryByTestId("engine-moment-undo-run")).toBeNull();
        return;
      }
      fireEvent.click(within(history).getByTestId("engine-moment-undo-run"));
      await screen.findByTestId("agent-run-undo-dialog");
      expect(planUndoAgentRun).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: WORKSPACE.workspaceId, agentRunId: "run-1" }),
      );
    },
  );
  it("offers no Undo run to a Room, or from an earlier Notice's Undo, while History is paused", async () => {
    let status: SyncStatusResult = SYNCED;
    const planUndoAgentRun = vi.fn(() => new Promise(() => undefined));
    const { api, emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async () => status),
      planUndoAgentRun,
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalled());
    await waitFor(() => expect(runtime?.undoAgentRun).toBeDefined());
    // A Notice keeps the opener it was given.
    const open = runtime!.undoAgentRun!;

    status = { ...SYNCED, historyCaptureFailed: true, engineStoreRefused: null };
    act(() => emitActivity([]));
    await waitFor(() => expect(runtime!.undoAgentRun).toBeUndefined());
    act(() => open({ agentRunId: "run-1", agentName: "Nova" }));
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(screen.queryByTestId("agent-run-undo-dialog")).toBeNull();
    expect(planUndoAgentRun).not.toHaveBeenCalled();

    // Once History records again, Undo run opens.
    status = SYNCED;
    act(() => emitActivity([]));
    await waitFor(() => expect(runtime!.undoAgentRun).toBeDefined());
    act(() => runtime!.undoAgentRun!({ agentRunId: "run-1", agentName: "Nova" }));
    await screen.findByTestId("agent-run-undo-dialog");
  });
  it("keeps Undo off the Notice of an Undo run confirmed after History pauses", async () => {
    let status: SyncStatusResult = SYNCED;
    const { api, emitActivity } = setupBridge({
      getSyncStatus: vi.fn(async () => status),
      planUndoAgentRun: vi.fn(async () => ({
        agentRunId: "run-1",
        agentName: "Nova",
        planToken: "plan-token-1",
        truncated: false,
        scannedChanges: 1,
        restorable: [
          {
            objectId: "obj-plan",
            path: "notes/plan.md",
            earliestMomentId: "m-1",
            latestMomentId: "m-1",
            momentCount: 1,
            action: "restore" as const,
          },
        ],
        skipped: [],
      })),
      undoAgentRun: vi.fn(async () => ({
        agentRunId: "run-1",
        correlationId: "restore-agent-run-1",
        truncated: false,
        restored: [{ path: "notes/plan.md", restored: "text" as const, restoredMomentId: "r-1" }],
        skipped: [],
        failed: [],
      })),
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(runtime?.undoAgentRun).toBeDefined());
    act(() => runtime!.undoAgentRun!({ agentRunId: "run-1", agentName: "Nova" }));
    const dialog = await screen.findByTestId("agent-run-undo-dialog");
    const confirm = await within(dialog).findByTestId("agent-run-undo-confirm");

    status = { ...SYNCED, historyCaptureFailed: true, engineStoreRefused: null };
    act(() => emitActivity([]));
    await waitFor(() => expect(runtime!.undoAgentRun).toBeUndefined());
    fireEvent.click(confirm);
    const notice = await screen.findByTestId("workspace-shell-notice");
    await waitFor(() => expect(notice.textContent).toContain("Undid 1 file."));
    expect(within(notice).queryByRole("button", { name: "Undo" })).toBeNull();
    expect(api.undoAgentRun).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["can't record", { historyRecordingUnavailable: true }],
    ["has paused", { historyCaptureFailed: true }],
  ])("marks no changes on a page whose home's History %s", async (_, status) => {
    const { api } = setupBridge({
      ...agentChangeBridge(),
      getSyncStatus: vi.fn(async () => ({ ...SYNCED, ...status })),
    });
    let runtime: CanvasRuntimeHandle | undefined;
    renderHost(vi.fn(), { onRuntime: (next) => (runtime = next) });
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));

    act(() => runtime!.openHomeFile("notes.md"));
    await screen.findByTestId("markdown-editor");
    await waitFor(() => expect(api.openEngineYDocSession).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(api.listEngineMoments).not.toHaveBeenCalled();
    expect(document.querySelector(".dohc-change-mark")).toBeNull();
  });
});
