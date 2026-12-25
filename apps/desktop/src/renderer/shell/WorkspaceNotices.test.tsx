// @vitest-environment jsdom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INVALID_USAGE_RECORD,
  type CaptureRecoveryStatusResult,
  type ChatDispatchNoticesEvent,
  type CollectionCopiesLeft,
  type SignInNotEndedEvent,
  type EngineYDocSaveStateEvent,
  type KeptTyping,
  type NoticeRow,
  type ListOwnerLiveRecoveryPackagesResult,
  type LiveDraftRecoveryChangedEvent,
  type LiveDraftRecoveryRecord,
  type ReadCrashReportResult,
  type SyncStatusResult,
  type UsageRecordResult,
  type WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { deferred } from "../../testing/deferred";
import { resetOrphanedDrafts } from "../orphanedDrafts";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { StandaloneNotices } from "./connectionNotices";
import { reportInstallationFailure, useInstallationNotices } from "./installationNotices";
import { CAPTURE_RECOVERY_TITLE } from "./useCaptureRecoveryNotices";
import type { SentNotices } from "./useSentNotices";
import {
  useWorkspaceNotices,
  type WorkspaceNoticesHandle,
  type WorkspaceNoticesProps,
} from "./WorkspaceNotices";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

const HOME_A: WorkspaceSummary = {
  workspaceId: "ws-canvas-a",
  rootPath: "/home/sam/dohc/shop",
  kind: "personal",
  mode: "local-first",
};
const HOME_B: WorkspaceSummary = {
  workspaceId: "ws-canvas-b",
  rootPath: "/home/sam/dohc/fair",
  kind: "personal",
  mode: "local-first",
};

const SYNCED: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

const draftRecord = (path: string, text: string): LiveDraftRecoveryRecord => ({
  recordId: (path.length.toString(16) + "a".repeat(64)).slice(0, 64),
  path,
  objectId: `object:${path}`,
  text,
  updateBase64: "",
});

// The bridge as main answers this owner. A read the test names answers from
// `answers`; every other read stays pending, and every subscription is a no-op.
type Answers = {
  listLiveDraftRecovery: (input: { workspaceId: string }) => Promise<LiveDraftRecoveryRecord[]>;
  readCrashReport: () => Promise<ReadCrashReportResult>;
  listKeptTyping: () => Promise<KeptTyping[]>;
  getCaptureRecoveryStatus: (input: {
    workspaceId: string;
  }) => Promise<CaptureRecoveryStatusResult>;
  listOwnerLiveRecoveryPackages: (input: {
    workspaceId: string;
  }) => Promise<ListOwnerLiveRecoveryPackagesResult>;
  readCollectionCopiesLeft: () => Promise<CollectionCopiesLeft>;
  readUsageRecord: () => Promise<UsageRecordResult>;
  retryFileObservation: (input: { workspaceId: string }) => Promise<SyncStatusResult>;
  cloudStopSync: () => Promise<{ workspaceId: string; status: SyncStatusResult }>;
  registerChatDispatchNotices: (input: {
    workspaceId: string;
  }) => Promise<ChatDispatchNoticesEvent>;
  listChatChannels: (input: { workspaceId: string }) => Promise<{
    channels: Array<{
      id: string;
      name: string;
      slug: string;
      kind: "channel" | "agent" | "dm";
      createdAtMs: number;
      updatedAtMs: number;
      threadCount: number;
      unreadCount: number;
    }>;
    fileThreads: unknown[];
  }>;
  listChannelThreads: (input: {
    workspaceId: string;
    channelId: string;
    lane: "chat" | "posts";
  }) => Promise<{
    threads: Array<{
      id: string;
      channelId: string;
      lane: "chat" | "posts";
      title: string;
      createdAtMs: number;
      updatedAtMs: number;
      messageCount: number;
      lastReadSequence: number;
      unreadCount: number;
    }>;
  }>;
};
let answers: Answers;
let draftsChanged: ((event: LiveDraftRecoveryChangedEvent) => void) | null;
let usageRecordStopped: (() => void) | null;
let signInNotEnded: ((session: SignInNotEndedEvent) => void) | null;
let chatDispatchListener: ((event: ChatDispatchNoticesEvent) => void) | null;
let bridgeSpies: {
  retryFileObservation: ReturnType<typeof vi.fn>;
  cloudStopSync: ReturnType<typeof vi.fn>;
};

function stubBridge(): void {
  const retryFileObservation = vi.fn((input: { workspaceId: string }) =>
    answers.retryFileObservation(input),
  );
  const cloudStopSync = vi.fn(() => answers.cloudStopSync());
  bridgeSpies = { retryFileObservation, cloudStopSync };
  const named: Record<string, unknown> = {
    platform: "win32",
    listLiveDraftRecovery: vi.fn((input: { workspaceId: string }) =>
      answers.listLiveDraftRecovery(input),
    ),
    readCrashReport: vi.fn(() => answers.readCrashReport()),
    listKeptTyping: vi.fn(() => answers.listKeptTyping()),
    getCaptureRecoveryStatus: vi.fn((input: { workspaceId: string }) =>
      answers.getCaptureRecoveryStatus(input),
    ),
    listOwnerLiveRecoveryPackages: vi.fn((input: { workspaceId: string }) =>
      answers.listOwnerLiveRecoveryPackages(input),
    ),
    readCollectionCopiesLeft: vi.fn(() => answers.readCollectionCopiesLeft()),
    readUsageRecord: vi.fn(() => answers.readUsageRecord()),
    retryFileObservation,
    cloudStopSync,
    registerChatDispatchNotices: vi.fn((input: { workspaceId: string }) =>
      answers.registerChatDispatchNotices(input),
    ),
    listChatChannels: vi.fn((input: { workspaceId: string }) => answers.listChatChannels(input)),
    listChannelThreads: vi.fn(
      (input: { workspaceId: string; channelId: string; lane: "chat" | "posts" }) =>
        answers.listChannelThreads(input),
    ),
    onLiveDraftRecoveryChanged: (listener: (event: LiveDraftRecoveryChangedEvent) => void) => {
      draftsChanged = listener;
      return () => {
        if (draftsChanged === listener) draftsChanged = null;
      };
    },
    onSignInNotEnded: (listener: (session: SignInNotEndedEvent) => void) => {
      signInNotEnded = listener;
      return () => {
        if (signInNotEnded === listener) signInNotEnded = null;
      };
    },
    onUsageRecordStopped: (listener: () => void) => {
      usageRecordStopped = listener;
      return () => {
        if (usageRecordStopped === listener) usageRecordStopped = null;
      };
    },
    onChatDispatchNotices: (listener: (event: ChatDispatchNoticesEvent) => void) => {
      chatDispatchListener = listener;
      return () => {
        if (chatDispatchListener === listener) chatDispatchListener = null;
      };
    },
  };
  vi.stubGlobal(
    "dohcDesktop",
    new Proxy(named, {
      get(target, key) {
        if (typeof key !== "string" || key === "then") return undefined;
        if (key in target) return target[key];
        if (/^on[A-Z]/u.test(key)) return () => () => undefined;
        return () => new Promise(() => undefined);
      },
    }),
  );
}

beforeEach(() => {
  draftsChanged = null;
  usageRecordStopped = null;
  signInNotEnded = null;
  chatDispatchListener = null;
  answers = {
    listLiveDraftRecovery: async () => [],
    readCrashReport: async () => ({ report: null, sendTo: null }),
    listKeptTyping: async () => [],
    getCaptureRecoveryStatus: async () => ({ captureRecoveries: [], mergeRemovals: [] }),
    listOwnerLiveRecoveryPackages: async () => ({ packages: [] }),
    readCollectionCopiesLeft: async () => ({
      workspaces: [],
      recordUnreadable: false,
      sweepPending: false,
    }),
    readUsageRecord: async () => ({
      status: "readable",
      enabled: false,
      since: null,
      incompleteDays: 0,
      rows: [],
      file: "/state/usage-record.json",
      setAside: null,
    }),
    retryFileObservation: async () => SYNCED,
    cloudStopSync: async () => ({
      workspaceId: HOME_A.workspaceId,
      status: {
        ...SYNCED,
        syncPause: { atMs: 1, author: { kind: "person", personId: "self", self: true } },
      },
    }),
    registerChatDispatchNotices: async ({ workspaceId }) => ({
      workspaceId,
      revision: 0,
      notices: [],
    }),
    listChatChannels: async () => ({ channels: [], fileThreads: [] }),
    listChannelThreads: async () => ({ threads: [] }),
  };
  stubBridge();
});

afterEach(() => {
  cleanup();
  resetOrphanedDrafts();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type OwnerProps = Partial<WorkspaceNoticesProps> & {
  onHandle?: (handle: WorkspaceNoticesHandle) => void;
};

function Owner(props: OwnerProps) {
  const workspace = props.workspace ?? HOME_A;
  // As CanvasShell mounts it: one session per visit, the same owner across a switch.
  return (
    <WorkspaceSessionProvider workspaceId={workspace.workspaceId}>
      <Canvas {...props} workspace={workspace} />
    </WorkspaceSessionProvider>
  );
}

// Each status read a live editing step asks for starts and is answered at
// once, so the step can run again.
const statusCounts = { started: 0, answered: 0 };
const STATUS_READS = {
  counts: statusCounts,
  readAgain: async () => {
    statusCounts.started += 1;
    statusCounts.answered = statusCounts.started;
  },
};

function Canvas({ onHandle, ...rest }: OwnerProps & { workspace: WorkspaceSummary }) {
  const notices = useWorkspaceNotices({
    userSettings: null,
    syncStatus: SYNCED,
    ready: true,
    statusReads: STATUS_READS,
    refreshWorkspaceRegistry: async () => [],
    onOpenTarget: async () => null,
    onOpenAppAccess: () => {},
    ...rest,
  });
  onHandle?.(notices.handle);
  return notices.render(<p>Canvas</p>);
}

async function openNotices(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(await screen.findByTestId("notice-center-toggle"));
  return screen.findByTestId("notice-center");
}

const NO_SENT_NOTICES: SentNotices = {
  account: null,
  notices: [],
  settled: true,
  listFailure: null,
  relist: () => {},
  toast: null,
  hideToast: () => {},
  read: async () => {},
  dismiss: async () => {},
};

describe("WorkspaceNotices", () => {
  it("shows an app that waits only in its own home, across a switch", async () => {
    const notices = [
      {
        store: "local",
        noticeId: "app-waits:1",
        kind: "app-waits",
        workspaceId: HOME_A.workspaceId,
        title: "board waits for you",
        body: "It asks to use Stock.",
        target: { path: "board" },
        readAtMs: null,
      },
    ] as NoticeRow[];
    const sentNotices = { ...NO_SENT_NOTICES, notices };
    const onOpenAppAccess = vi.fn();
    const view = render(<Owner sentNotices={sentNotices} onOpenAppAccess={onOpenAppAccess} />);
    const toast = await screen.findByTestId("workspace-shell-notice");
    expect(toast.textContent).toContain("board waits for you");
    // The general list shows it nowhere, here or in another home.
    expect(screen.getByTestId("notice-center-toggle").getAttribute("aria-label")).toBe(
      "Notices, 1 unread",
    );
    // Nothing failed, so there is nothing to report.
    expect(within(toast).queryByRole("button", { name: "Details" })).toBeNull();
    fireEvent.click(within(toast).getByRole("button", { name: "App access" }));
    expect(onOpenAppAccess).toHaveBeenCalledExactlyOnceWith("board", undefined);
    view.rerender(<Owner sentNotices={sentNotices} workspace={HOME_B} />);
    await waitFor(() => expect(screen.queryByText(/It asks to use Stock/)).toBeNull());
    // Home B has nothing to say, so it shows no Notices at all.
    expect(screen.queryByTestId("notice-center-toggle")).toBeNull();
  });

  it("shows the home's set-aside edits in Notices with nothing else to report", async () => {
    const user = userEvent.setup();
    answers.listLiveDraftRecovery = async ({ workspaceId }) =>
      workspaceId === HOME_A.workspaceId ? [draftRecord("stock/list.md", "12 mugs")] : [];
    render(<Owner />);

    expect(screen.getByText("Canvas")).toBeTruthy();
    const center = await openNotices(user);
    const setAside = within(center).getByTestId("notice-set-aside-edits");
    expect(setAside.textContent).toContain("1 set-aside edit is waiting");
    expect(setAside.textContent).toContain("stock/list.md");
  });

  it("reads the set-aside edits again when main changes them for this home only", async () => {
    const user = userEvent.setup();
    render(<Owner />);
    await waitFor(() => expect(draftsChanged).not.toBeNull());
    expect(screen.queryByTestId("workspace-notices")).toBeNull();

    answers.listLiveDraftRecovery = async ({ workspaceId }) =>
      workspaceId === HOME_A.workspaceId ? [draftRecord("deleted.md", "kept text")] : [];
    act(() => draftsChanged?.({ workspaceId: HOME_B.workspaceId }));
    // Another home's change reads nothing here.
    expect(screen.queryByTestId("workspace-notices")).toBeNull();
    act(() => draftsChanged?.({ workspaceId: HOME_A.workspaceId }));

    const center = await openNotices(user);
    expect(within(center).getByTestId("notice-set-aside-edits").textContent).toContain(
      "deleted.md",
    );
  });

  it("names the page whose last edits a version change kept, once and for this home only", async () => {
    const user = userEvent.setup();
    render(<Owner />);
    await waitFor(() => expect(draftsChanged).not.toBeNull());
    answers.listLiveDraftRecovery = async () => [draftRecord("trip/plan.md", "kept text")];
    act(() => draftsChanged?.({ workspaceId: HOME_B.workspaceId, kept: "other.md" }));
    act(() => draftsChanged?.({ workspaceId: HOME_A.workspaceId }));
    act(() => draftsChanged?.({ workspaceId: HOME_A.workspaceId, kept: "trip/plan.md" }));
    const words = "“trip/plan.md” has edits that weren't saved to it. They are kept in Notices.";
    expect(await screen.findAllByText(words)).toHaveLength(1);
    expect(screen.queryByText(/other\.md/)).toBeNull();
    const center = await openNotices(user);
    expect(within(center).getByTestId("notice-set-aside-edits").textContent).toContain(
      "trip/plan.md",
    );
  });

  it("keeps each home's notices and set-aside edits to that home across a switch", async () => {
    const user = userEvent.setup();
    const late = deferred<LiveDraftRecoveryRecord[]>();
    let readsOfA = 0;
    answers.listLiveDraftRecovery = ({ workspaceId }) => {
      if (workspaceId !== HOME_A.workspaceId) return Promise.resolve([]);
      readsOfA += 1;
      // The second read answers only after the switch. Coming back to A reads again.
      return readsOfA === 2 ? late.promise : Promise.resolve([draftRecord("a.md", "from A")]);
    };
    let handle = null as WorkspaceNoticesHandle | null;
    const view = render(<Owner onHandle={(next) => (handle = next)} />);
    await screen.findByTestId("workspace-notices");
    act(() => handle?.reportFailure({ message: "dohc could not save the stock list." }));
    let center = await openNotices(user);
    expect(within(center).getByTestId("notice-set-aside-edits").textContent).toContain("a.md");
    expect(within(center).getByText(/dohc could not save the stock list/u)).toBeTruthy();

    // A second read for A is still out when the person switches to B.
    act(() => draftsChanged?.({ workspaceId: HOME_A.workspaceId }));
    await waitFor(() => expect(readsOfA).toBe(2));
    view.rerender(<Owner workspace={HOME_B} onHandle={(next) => (handle = next)} />);
    await waitFor(() => expect(handle?.workspaceId).toBe(HOME_B.workspaceId));
    await act(async () => {
      late.resolve([draftRecord("late.md", "late from A")]);
      await late.promise;
    });
    await waitFor(() => expect(screen.queryByTestId("workspace-notices")).toBeNull());
    expect(screen.queryByText(/dohc could not save the stock list/u)).toBeNull();
    expect(screen.queryByText("late.md")).toBeNull();

    // A's rows wait for A.
    view.rerender(<Owner workspace={HOME_A} onHandle={(next) => (handle = next)} />);
    center = await openNotices(user);
    const setAside = within(center).getByTestId("notice-set-aside-edits");
    expect(setAside.textContent).toContain("a.md");
    expect(setAside.textContent).not.toContain("late.md");
  });

  it("shows a crash report and typing kept from a workspace no longer listed", async () => {
    const user = userEvent.setup();
    answers.readCrashReport = async () => ({
      report: {
        revision: 1,
        through: 1,
        read: false,
        source: "window",
        problems: 1,
        atMs: 1_000,
        text: "renderer gone",
      },
      sendTo: null,
    });
    answers.listKeptTyping = async () => [
      {
        workspaceId: "ws-joined-gone",
        recordId: "b".repeat(64),
        path: "orders.md",
        text: "two more scarves",
      },
    ];
    render(<Owner />);

    expect(
      (await screen.findAllByText("A dohc window stopped unexpectedly")).length,
    ).toBeGreaterThan(0);
    const center = await openNotices(user);
    expect(within(center).getByTestId("notice-kept-typing").textContent).toContain("orders.md");
  });

  it("opens the recovery change a capture recovery names", async () => {
    const user = userEvent.setup();
    const onOpenRecoveryMoment = vi.fn<(momentId: string, path: string) => void>();
    answers.getCaptureRecoveryStatus = async ({ workspaceId }) => ({
      captureRecoveries:
        workspaceId === HOME_A.workspaceId
          ? [
              {
                momentId: "moment-recovery-a",
                versionId: "main",
                objectId: "object-a",
                path: "notes/fair.md",
                captureMomentId: "capture-a",
                deleted: false,
              },
            ]
          : [],
      mergeRemovals: [],
    });
    render(<Owner onOpenRecoveryMoment={onOpenRecoveryMoment} />);

    const center = await openNotices(user);
    expect(await within(center).findByText(CAPTURE_RECOVERY_TITLE)).toBeTruthy();
    await user.click(within(center).getByRole("button", { name: "Open History" }));
    expect(onOpenRecoveryMoment).toHaveBeenCalledWith("moment-recovery-a", "notes/fair.md");
  });

  it("offers Review for a sync conflict and runs the conflict step", async () => {
    const user = userEvent.setup();
    const onOpenConflicts = vi.fn();
    render(
      <Owner
        syncStatus={{ ...SYNCED, state: "conflict", conflictCount: 2 }}
        onOpenConflicts={onOpenConflicts}
      />,
    );

    const center = await openNotices(user);
    expect(within(center).getByText("2 files changed on two machines")).toBeTruthy();
    await user.click(within(center).getByRole("button", { name: "Review" }));
    expect(onOpenConflicts).toHaveBeenCalledOnce();
  });

  it("opens Notices on request and gives children the reporters", async () => {
    let handle = null as WorkspaceNoticesHandle | null;
    render(<Owner onHandle={(next) => (handle = next)} />);
    await waitFor(() => expect(handle).not.toBeNull());
    expect(screen.queryByTestId("workspace-notices")).toBeNull();

    act(() => handle?.openNotices());
    expect(await screen.findByTestId("notice-center")).toBeTruthy();
    expect(handle?.failedSaves).toBe(0);
  });

  it("surfaces main-produced phone-app, waiting-Collection, file-watch, leftover-copy, recovery-package, and usage-record notices", async () => {
    const user = userEvent.setup();
    answers.listOwnerLiveRecoveryPackages = async () => ({
      packages: [{ path: "notes/order.md", packagePath: "/tmp/recovery/order.json" }],
    });
    answers.readCollectionCopiesLeft = async () => ({
      workspaces: ["/home/sam/dohc/old-shop"],
      recordUnreadable: false,
      sweepPending: false,
    });
    render(
      <Owner
        syncStatus={{
          ...SYNCED,
          collectionsWaitingForSync: "sync",
          appsNotSent: [{ appRoot: "stock-orders", reason: "offline" }],
          fileObservationFailure: "unavailable",
        }}
      />,
    );

    const center = await openNotices(user);
    expect(await within(center).findByText("Collection updates are waiting")).toBeTruthy();
    expect(within(center).getByText("App not sent to your phones")).toBeTruthy();
    expect(within(center).getByText(/stock-orders/)).toBeTruthy();
    expect(within(center).getByText(/Kept edits for notes\/order\.md/)).toBeTruthy();
    expect(within(center).getByText(/offline Collection copies/)).toBeTruthy();
    expect(
      within(center).getByText("dohc could not watch file changes for this workspace."),
    ).toBeTruthy();

    act(() => usageRecordStopped?.());
    expect(await within(center).findByText(/usage record changed outside dohc/)).toBeTruthy();
  });

  it("says a sign-in may still be active when Disconnect could not end it on the server", async () => {
    const user = userEvent.setup();
    render(<Owner syncStatus={SYNCED} />);
    act(() =>
      signInNotEnded?.({ serverUrl: "https://files.example.test", email: "sam@example.test" }),
    );
    const row = await within(await openNotices(user)).findByText(/may still be active there/);
    expect(row.textContent).toContain("files.example.test");
    expect(row.textContent).toContain("sam@example.test");
    expect(row.textContent).toContain("on your phone or another computer");
    expect(row.textContent).toContain("Signed-in devices");
  });

  it("says a sign-in may still be active when Disconnect couldn't read which one it removed", async () => {
    const user = userEvent.setup();
    render(<Owner syncStatus={SYNCED} />);
    act(() => signInNotEnded?.(null));
    const row = await within(await openNotices(user)).findByText(/may still be active/);
    expect(row.textContent).toContain("Signed-in devices");
    expect(row.textContent).toContain("reset your password to sign out every device.");
    expect(row.textContent).not.toMatch(/undefined|null/);
  });

  it.each([
    [
      "a very long address",
      { serverUrl: `https://${"a".repeat(500)}.test`, email: "sam@example.test" },
    ],
    [
      "a line break in it",
      { serverUrl: "https://files.example.test", email: "sam\n@example.test" },
    ],
  ])("says all of it without naming a sign-in that has %s", async (_name, session) => {
    const user = userEvent.setup();
    render(<Owner syncStatus={SYNCED} />);
    act(() => signInNotEnded?.(session));
    const row = await within(await openNotices(user)).findByText(/may still be active/);
    expect(row.textContent).toContain("reset your password to sign out every device.");
  });

  it("says so on a screen with no workspace shell, such as an unfinished download", async () => {
    const user = userEvent.setup();
    render(
      <StandaloneNotices>
        <p>Download</p>
      </StandaloneNotices>,
    );
    act(() =>
      signInNotEnded?.({ serverUrl: "https://files.example.test", email: "sam@example.test" }),
    );
    expect(
      await within(await openNotices(user)).findByText(/may still be active there/),
    ).toBeTruthy();
  });

  it("leads to sync settings only when the server doesn't have the workspace", async () => {
    const user = userEvent.setup();
    const onOpenSyncSettings = vi.fn();
    const failing = (cause: "workspace-unavailable" | "server-unreachable") => (
      <Owner
        onOpenSyncSettings={onOpenSyncSettings}
        syncStatus={{
          ...SYNCED,
          syncFailure: { cause, detail: "workspace unavailable", sinceMs: 1, attempts: 3 },
        }}
      />
    );
    const { rerender } = render(failing("workspace-unavailable"));
    const center = await openNotices(user);
    await user.click(await within(center).findByRole("button", { name: "Open sync settings" }));
    expect(onOpenSyncSettings).toHaveBeenCalledOnce();

    rerender(failing("server-unreachable"));
    const reopened = await openNotices(user);
    expect(await within(reopened).findByText(/could not reach the server/)).toBeTruthy();
    expect(within(reopened).queryByRole("button", { name: "Open sync settings" })).toBeNull();
  });

  it("does not duplicate error words when retrying a stopped usage record fails, and offers Usage record controls in Privacy", async () => {
    const user = userEvent.setup();
    let handle = null as WorkspaceNoticesHandle | null;
    answers.readUsageRecord = async () => {
      throw new Error("Permission denied.");
    };
    render(
      <Owner
        userSettings={{ settings: DEFAULT_USER_SETTINGS, source: "default" }}
        onChangePrivacy={vi.fn()}
        onHandle={(next) => (handle = next)}
      />,
    );
    await waitFor(() => expect(handle).not.toBeNull());

    act(() => usageRecordStopped?.());
    const center = await openNotices(user);
    const stoppedRow = (
      await within(center).findByText(/usage record changed outside dohc/)
    ).closest("li")!;
    await user.click(within(stoppedRow).getByRole("button", { name: "Try again" }));
    const retryCenter = await openNotices(user);
    const retryRow = await within(retryCenter).findByText(
      "dohc could not open the usage record. Permission denied.",
    );
    expect(retryRow.textContent).toBe("dohc could not open the usage record. Permission denied.");

    answers.readUsageRecord = async () => ({
      status: "unreadable",
      code: INVALID_USAGE_RECORD,
      file: "/state/usage-record.json",
      setAside: null,
    });
    act(() => handle?.openPrivacy());
    const dialog = await screen.findByTestId("first-run-privacy-dialog");
    expect(within(dialog).getByRole("heading", { name: "Reports" })).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: "Usage record" })).toBeTruthy();
    expect(await within(dialog).findByRole("button", { name: "Start a new record" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Close privacy settings" }));
    expect(screen.queryByTestId("first-run-privacy-dialog")).toBeNull();
  });

  it("still opens Usage record controls in Privacy when user settings are unavailable", async () => {
    let handle = null as WorkspaceNoticesHandle | null;
    answers.readUsageRecord = async () => ({
      status: "unreadable",
      code: INVALID_USAGE_RECORD,
      file: "/state/usage-record.json",
      setAside: null,
    });
    render(<Owner userSettings={null} onHandle={(next) => (handle = next)} />);
    await waitFor(() => expect(handle).not.toBeNull());

    act(() => handle?.openPrivacy());
    const dialog = await screen.findByTestId("first-run-privacy-dialog");
    expect(within(dialog).queryByRole("heading", { name: "Reports" })).toBeNull();
    expect(within(dialog).getByRole("heading", { name: "Usage record" })).toBeTruthy();
    expect(await within(dialog).findByRole("button", { name: "Start a new record" })).toBeTruthy();
  });

  it("keeps file-observation failure across null loading syncStatus and re-files after retry clears and fails again", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <Owner syncStatus={{ ...SYNCED, fileObservationFailure: "unavailable" }} />,
    );
    const center = await openNotices(user);
    const row = (
      await within(center).findByText("dohc could not watch file changes for this workspace.")
    ).closest("li")!;

    // Loading syncStatus (null) must not clear an active file-observation failure.
    rerender(<Owner syncStatus={null} />);
    expect(
      within(center).getByText("dohc could not watch file changes for this workspace."),
    ).toBeTruthy();

    // Retry clears the failure and resets filedObservationFailure so a later same-reason status re-files.
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridgeSpies.retryFileObservation).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByTestId("notice-center")).toBeNull());

    rerender(<Owner syncStatus={{ ...SYNCED, fileObservationFailure: "unavailable" }} />);
    const reopened = await openNotices(user);
    expect(
      await within(reopened).findByText("dohc could not watch file changes for this workspace."),
    ).toBeTruthy();
  });

  it("retries when the folder returns but keeps manual retry blocked behind the missing cover", async () => {
    const user = userEvent.setup();
    const saveListeners = new Set<(event: EngineYDocSaveStateEvent) => void>();
    const retryEngineYDocSave = vi.fn(async () => "closed" as const);
    Object.assign(window.dohcDesktop!, {
      retryEngineYDocSave,
      onEngineYDocSaveState: (listener: (event: EngineYDocSaveStateEvent) => void) => {
        saveListeners.add(listener);
        return () => saveListeners.delete(listener);
      },
    });
    const { rerender } = render(
      <Owner workspaceStopped syncStatus={{ ...SYNCED, workspaceFolderUnreadable: true }} />,
    );
    act(() => {
      for (const listener of saveListeners) {
        listener({
          sessionId: "session-1",
          workspaceId: HOME_A.workspaceId,
          path: "notes/a.md",
          state: {
            kind: "error",
            reason: "dohc could not confirm the file was saved.",
            issueId: null,
          },
          saveFailure: { reason: "read-only" },
          closing: true,
          seq: 1,
        });
      }
    });

    rerender(<Owner workspaceStopped syncStatus={{ ...SYNCED, workspaceFolderMissing: true }} />);
    expect(retryEngineYDocSave).not.toHaveBeenCalled();
    const center = await openNotices(user);
    const retry = () => {
      const row = within(center).getByText("Could not save notes/a.md").closest("li")!;
      return within(row).getByRole("button", { name: "Try again" });
    };
    expect(retry().hasAttribute("disabled")).toBe(true);

    // The cover remains until its own Try again reloads the window.
    rerender(<Owner workspaceStopped syncStatus={SYNCED} />);
    expect(retryEngineYDocSave).toHaveBeenCalledWith({
      workspaceId: HOME_A.workspaceId,
      path: "notes/a.md",
    });
    expect(retry().hasAttribute("disabled")).toBe(true);
    await user.click(retry());
    expect(retryEngineYDocSave).toHaveBeenCalledOnce();
    rerender(<Owner syncStatus={SYNCED} />);
    expect(retry().hasAttribute("disabled")).toBe(false);
  });

  it("routes paused-agent notices with channel and focusThreadId on both title click and Open, and handles Pause sync", async () => {
    const user = userEvent.setup();
    const onOpenTarget = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("Room not on stage.");
    const onSyncPaused = vi.fn();
    answers.listChatChannels = async () => ({
      channels: [
        {
          id: "chan-room",
          name: "Room",
          slug: "room",
          kind: "channel",
          createdAtMs: 1,
          updatedAtMs: 1,
          threadCount: 2,
          unreadCount: 0,
        },
      ],
      fileThreads: [],
    });
    answers.listChannelThreads = async ({ lane }) => ({
      threads:
        lane === "chat"
          ? [
              {
                id: "thread-1",
                channelId: "chan-room",
                lane: "chat",
                title: "",
                createdAtMs: 1,
                updatedAtMs: 1,
                messageCount: 1,
                lastReadSequence: 1,
                unreadCount: 0,
              },
              {
                id: "thread-2",
                channelId: "chan-room",
                lane: "chat",
                title: "",
                createdAtMs: 2,
                updatedAtMs: 2,
                messageCount: 2,
                lastReadSequence: 2,
                unreadCount: 0,
              },
            ]
          : [],
    });
    render(
      <Owner
        syncStatus={{ ...SYNCED, collectionsWaitingForSync: "sync" }}
        onOpenTarget={onOpenTarget}
        onSyncPaused={onSyncPaused}
      />,
    );

    await waitFor(() => expect(chatDispatchListener).not.toBeNull());
    act(() =>
      chatDispatchListener?.({
        workspaceId: HOME_A.workspaceId,
        revision: 1,
        notices: [
          {
            id: "n-paused",
            reason: "budget-paused",
            channelId: "chan-room",
            threadId: "thread-2",
            message: "Replies paused after budget limit.",
          },
        ],
      }),
    );

    const center = await openNotices(user);
    const pausedRow = (await within(center).findByText("Agent replies paused")).closest("li")!;
    // Clicking the title routes with both channel and thread.
    await user.click(within(pausedRow).getByRole("button", { name: "Agent replies paused" }));
    await waitFor(() =>
      expect(onOpenTarget).toHaveBeenNthCalledWith(
        1,
        { to: "chat", channel: "chan-room", thread: "thread-2" },
        expect.any(AbortSignal),
      ),
    );
    // Clicking Open preserves channel + focusThreadId and surfaces a non-null refusal warning.
    const center2 = await openNotices(user);
    const pausedRow2 = (await within(center2).findByText("Agent replies paused")).closest("li")!;
    await user.click(within(pausedRow2).getByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(onOpenTarget).toHaveBeenNthCalledWith(
        2,
        { to: "chat", channel: "chan-room", thread: "thread-2" },
        expect.any(AbortSignal),
      ),
    );
    const center3 = await openNotices(user);
    expect(await within(center3).findByText("Room not on stage.")).toBeTruthy();

    // Pausing sync from Collection updates are waiting invokes onSyncPaused.
    const waitingRow = within(center3).getByText("Collection updates are waiting").closest("li")!;
    await user.click(within(waitingRow).getByRole("button", { name: "Pause sync" }));
    await waitFor(() => expect(onSyncPaused).toHaveBeenCalledOnce());
  });

  it("preserves channel and thread on Open for a single-thread paused Room and forwards serverUrl on installation-error retry", async () => {
    const user = userEvent.setup();
    const onOpenTarget = vi.fn().mockResolvedValue(null);
    const onConnectServer = vi.fn();
    let reviewing = false;
    answers.listChatChannels = async () => ({
      channels: [
        {
          id: "chan-single",
          name: "Room",
          slug: "room",
          kind: "channel",
          createdAtMs: 1,
          updatedAtMs: 1,
          threadCount: 1,
          unreadCount: 0,
        },
      ],
      fileThreads: [],
    });
    answers.listChannelThreads = async ({ lane }) => ({
      threads:
        lane === "chat"
          ? [
              {
                id: "thread-only",
                channelId: "chan-single",
                lane: "chat",
                title: "",
                createdAtMs: 1,
                updatedAtMs: 1,
                messageCount: 1,
                lastReadSequence: 1,
                unreadCount: 0,
              },
            ]
          : [],
    });
    render(
      <Owner
        onOpenTarget={onOpenTarget}
        onConnectServer={onConnectServer}
        reviewingAccountDeletion={() => reviewing}
      />,
    );

    await waitFor(() => expect(chatDispatchListener).not.toBeNull());
    act(() =>
      chatDispatchListener?.({
        workspaceId: HOME_A.workspaceId,
        revision: 1,
        notices: [
          {
            id: "n-single",
            reason: "budget-paused",
            channelId: "chan-single",
            threadId: "thread-only",
            message: "Replies paused in single-thread Room.",
          },
        ],
      }),
    );

    const center = await openNotices(user);
    const pausedRow = (await within(center).findByText("Agent replies paused")).closest("li")!;
    await user.click(within(pausedRow).getByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(onOpenTarget).toHaveBeenCalledWith(
        { to: "chat", channel: "chan-single", thread: "thread-only" },
        expect.any(AbortSignal),
      ),
    );

    // Installation error retry forwards serverUrl unless account deletion is under review.
    act(() =>
      reportInstallationFailure({
        message: "dohc could not reach this server.",
        cause: null,
        serverUrl: "https://cloud.dohc.test",
        retry: () => false,
      }),
    );
    reviewing = true;
    const center2 = await openNotices(user);
    const connRow = (await within(center2).findByText("dohc could not reach this server.")).closest(
      "li",
    )!;
    await user.click(within(connRow).getByRole("button", { name: "Try again" }));
    expect(onConnectServer).not.toHaveBeenCalled();

    reviewing = false;
    const center3 = await openNotices(user);
    const connRow2 = (
      await within(center3).findByText("dohc could not reach this server.")
    ).closest("li")!;
    await user.click(within(connRow2).getByRole("button", { name: "Try again" }));
    expect(onConnectServer).toHaveBeenCalledWith("https://cloud.dohc.test");

    // One with nothing to try again offers no Try again.
    act(() => reportInstallationFailure({ message: "You left too soon.", serverUrl: null }));
    const leftRow = (
      await within(await openNotices(user)).findByText("You left too soon.")
    ).closest("li")!;
    expect(within(leftRow).queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

it("hears a failure from the moment its home starts to open", () => {
  // Opening a home ends the work of the one left, which then says so.
  const left = { message: "You left too soon.", serverUrl: null };
  function Opening() {
    useEffect(() => reportInstallationFailure(left), []);
    return null;
  }
  const heard = vi.fn();
  function Shell() {
    useInstallationNotices(heard);
    return <Opening />;
  }
  render(<Shell />);
  expect(heard).toHaveBeenCalledExactlyOnceWith(left);
});

it("keeps the children's handle when the shell re-renders with the same props", async () => {
  const seen: WorkspaceNoticesHandle[] = [];
  const registry = async () => [];
  const owner = () => (
    <Owner refreshWorkspaceRegistry={registry} onHandle={(next) => seen.push(next)} />
  );
  const view = render(owner());
  // Let the boot reads settle first.
  await act(async () => undefined);
  const before = seen.at(-1);
  view.rerender(owner());
  expect(seen.length).toBeGreaterThan(1);
  expect(seen.at(-1)).toBe(before);
});

describe("a note whose edits dohc kept but could not save", () => {
  const refusal = (
    noticeId: string,
    reason: string,
    title: string,
    body: string,
    path: string,
  ): NoticeRow => ({
    store: "local",
    noticeId,
    kind: "sync-refusal",
    workspaceId: HOME_A.workspaceId,
    recipientShareId: null,
    senderKind: null,
    senderLabel: null,
    title,
    body,
    detail: `${reason}\nWorkspace: ${HOME_A.workspaceId}`,
    target: { path },
    createdAtMs: 1_000,
    readAtMs: null,
    postedHere: false,
  });
  const pending = refusal(
    "save-pending",
    "markdown-save-pending",
    "Edits not saved to list.md",
    "The file still needs saving. dohc kept your edits. Open the note to save them.",
    "stock/list.md",
  );
  const other = refusal(
    "other-refusal",
    "Review this file",
    "A change needs your review",
    'dohc could not update "stock/fair.md". Review the file, then try sync again.',
    "stock/fair.md",
  );
  const sent = (notices: NoticeRow[], toast: NoticeRow | null = null): SentNotices => ({
    account: null,
    notices,
    settled: true,
    listFailure: null,
    relist: () => undefined,
    toast,
    hideToast: () => undefined,
    read: async () => undefined,
    dismiss: async () => undefined,
  });

  it("offers Open note and no Try again in its own home, beside other refusals", async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();
    render(<Owner sentNotices={sent([pending, other])} onOpenFile={onOpenFile} />);
    const center = await openNotices(user);
    const row = within(center).getByText("Edits not saved to list.md").closest("li")!;
    expect(row.textContent).toContain("The file still needs saving. dohc kept your edits.");
    expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(within(row).getByRole("button", { name: "Open note" }));
    expect(onOpenFile).toHaveBeenCalledWith("stock/list.md");
    const otherRow = within(center).getByText("A change needs your review").closest("li")!;
    expect(within(otherRow).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("offers Open note and no Try again from another home", async () => {
    const user = userEvent.setup();
    render(
      <Owner
        workspace={HOME_B}
        workspaces={[HOME_A, HOME_B]}
        sentNotices={sent([pending], pending)}
        onSwitchWorkspace={vi.fn()}
      />,
    );
    const toast = await screen.findByTestId("sent-notice-toast");
    expect(toast.getAttribute("role")).toBe("status");
    expect(within(toast).getByRole("button", { name: "Open note" })).toBeTruthy();
    expect(within(toast).queryByRole("button", { name: "Try again" })).toBeNull();
    const center = await openNotices(user);
    const row = within(center).getByTestId(`sent-notice-${pending.noticeId}`);
    expect(row.textContent).toContain("The file still needs saving.");
    expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
