// @vitest-environment jsdom
import { act, cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CaptureRecoveryStatusResult,
  CollectionCopiesLeft,
  KeptTyping,
  ListOwnerLiveRecoveryPackagesResult,
  LiveDraftRecoveryChangedEvent,
  LiveDraftRecoveryRecord,
  ReadCrashReportResult,
  SyncStatusResult,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { resetOrphanedDrafts } from "../orphanedDrafts";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CAPTURE_RECOVERY_TITLE } from "./useCaptureRecoveryNotices";
import {
  WorkspaceNotices,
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
};
let answers: Answers;
let draftsChanged: ((event: LiveDraftRecoveryChangedEvent) => void) | null;
let usageRecordStopped: (() => void) | null;

function stubBridge(): void {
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
    onLiveDraftRecoveryChanged: (listener: (event: LiveDraftRecoveryChangedEvent) => void) => {
      draftsChanged = listener;
      return () => {
        if (draftsChanged === listener) draftsChanged = null;
      };
    },
    onUsageRecordStopped: (listener: () => void) => {
      usageRecordStopped = listener;
      return () => {
        if (usageRecordStopped === listener) usageRecordStopped = null;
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
  };
  stubBridge();
});

afterEach(() => {
  cleanup();
  resetOrphanedDrafts();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function Owner(
  props: Partial<Omit<WorkspaceNoticesProps, "children">> & {
    onHandle?: (handle: WorkspaceNoticesHandle) => void;
  },
) {
  const { onHandle, ...rest } = props;
  const workspace = rest.workspace ?? HOME_A;
  // As CanvasShell mounts it: one session per visit, the same owner across a switch.
  return (
    <WorkspaceSessionProvider workspaceId={workspace.workspaceId}>
      <WorkspaceNotices
        userSettings={null}
        syncStatus={SYNCED}
        ready
        refreshWorkspaceRegistry={async () => []}
        {...rest}
        workspace={workspace}
      >
        {(handle) => {
          onHandle?.(handle);
          return <p>Canvas</p>;
        }}
      </WorkspaceNotices>
    </WorkspaceSessionProvider>
  );
}

async function openNotices(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(await screen.findByTestId("notice-center-toggle"));
  return screen.findByTestId("notice-center");
}

describe("WorkspaceNotices", () => {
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
});
