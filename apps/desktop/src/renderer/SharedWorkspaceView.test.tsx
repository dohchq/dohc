// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { cloneElement, useContext, useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { bridgeMock } from "./workbench/chatBridgeMock.testHarness";
import { arrowMark } from "./canvas/drawingScene.fixture";
import { ResizeObserverStub } from "./layout.testSupport";
import type {
  NoticeRow,
  RefreshSharedViewPayload,
  RefreshSharedViewResult,
  WorkspaceSummary,
} from "../ipc/bridgeContract";
import type { NoticeTarget } from "../notices/noticeTarget";
import type { CollectionPageProps } from "./CollectionPage";
import type { HeadingTarget } from "./MarkdownView";
import { confirmExternalOpen } from "./ExternalLinkConfirm";
import type { PathAllows } from "./shell/pathAllows";
import type { LevelMark } from "./workbench/membershipWords";
import type { RefreshCauses } from "./refreshCauses";
import { reportTextSave } from "./shell/useDocumentSaveNotices";
import { registerPendingEditorDraft } from "./pendingEditorDrafts";
import { RecoveryCloseGuard } from "./RecoveryCloseGuard";
import { ShareEditStands } from "./shell/shareAccessCheck";
import { SharedWorkspaceView } from "./SharedWorkspaceView";
import { collectionChangeShell, collectionChangesAdmitted } from "./collectionChangeShells";
import { inMemoryChat } from "./workbench/chatThreadView.testHarness";
import { ReactionStoreProvider } from "./workbench/reactionStore";
import { PendingSendsProvider } from "./workbench/pendingSends";
import {
  resetWriteQueuesForTests,
  writeQueueFor,
  type WriteQueueHost,
} from "./transactionalWriteQueue";

const mocks = vi.hoisted(() => ({
  writeAccess: vi.fn<(workspaceId: string, refusal: string | null) => void>(),
  collectionProps: null as null | Pick<CollectionPageProps, "onNewRecord" | "canSendChanges">,
}));

vi.mock("./FileInspector", () => ({
  FileInspector: (props: {
    path: string;
    allows?: PathAllows;
    refreshCauses?: RefreshCauses;
    headingTarget?: HeadingTarget;
    levelMark?: LevelMark | null;
    onOpenPath?: (path: string, heading?: HeadingTarget) => void;
    onSwitchAccount?: () => void;
  }) => (
    <div
      data-testid="inspector"
      data-can-switch-account={String(!!props.onSwitchAccount)}
      data-path={props.path}
      data-editable={String(props.allows?.editable)}
      data-received={String(props.allows?.received)}
      data-share={props.refreshCauses?.share}
      data-heading={props.headingTarget?.anchor}
      data-level={props.levelMark?.label}
      title={props.levelMark?.title}
    >
      <EditStands />
      {/* A page's [[Steps#plan]] link, as the page reports it. */}
      <button
        type="button"
        onClick={() => props.onOpenPath?.("Steps.md", { anchor: "plan", nonce: 1 })}
      >
        Follow section link
      </button>
    </div>
  ),
}));
vi.mock("./shell/lazyViews", () => ({
  LazyTransactionalCollection: (props: { datasetPath: string; tableId: string }) => (
    <div data-testid="collection" data-path={props.datasetPath} data-table={props.tableId} />
  ),
  LazySharedCanvasList: (props: {
    datasetId: string;
    tableId: string;
    writable: boolean;
    revision: number;
  }) => (
    <div
      data-testid="shared-list"
      data-dataset={props.datasetId}
      data-table={props.tableId}
      data-writable={String(props.writable)}
      data-revision={props.revision}
    />
  ),
  LazyCollectionPage: (props: CollectionPageProps) => {
    mocks.collectionProps = props;
    return (
      <div
        data-testid="doc-collection"
        data-path={props.collectionPath}
        data-readonly={String(props.readOnly)}
        data-records-only={String(props.recordsOnly)}
        data-received={String(props.receivedShare)}
      />
    );
  },
}));
vi.mock("./workbench/NoticeCenter", () => ({
  NoticeCenter: (props: {
    openRequest?: number;
    onDismissWorkspaceError?: (id: string) => void;
    onWorkspaceErrorAction?: (id: string) => void;
    workspaceErrors?: readonly {
      id: string;
      message: string;
      lead?: string;
      target?: NoticeTarget;
      actionLabel?: string;
    }[];
    onOpenTarget?: (target: NoticeTarget, signal: AbortSignal) => Promise<string | null>;
  }) => (
    <ul data-testid="notices" data-open={props.openRequest}>
      {props.workspaceErrors?.map((error) => (
        <li key={error.id}>
          {error.lead}
          {error.message}
          <button onClick={() => props.onDismissWorkspaceError?.(error.id)}>Dismiss row</button>
          {error.actionLabel ? (
            <button onClick={() => props.onWorkspaceErrorAction?.(error.id)}>
              {error.actionLabel}
            </button>
          ) : null}
          {error.target && props.onOpenTarget ? (
            <button
              type="button"
              onClick={() => void props.onOpenTarget?.(error.target!, new AbortController().signal)}
            >
              Open row
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  ),
}));
vi.mock("./UpdateButton", () => ({
  useDesktopUpdate: () => ({ run: async () => undefined }),
  useUpdateFailureNotices: () => undefined,
  TitlebarUpdateButton: () => null,
}));
vi.mock("./Titlebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./Titlebar")>()),
  Titlebar: () => <header />,
}));
vi.mock("./shell/useCrashReport", () => ({
  useCrashReport: () => ({
    crashReport: null,
    onDismissCrashReport: () => undefined,
    onReadCrashReport: () => undefined,
  }),
}));
vi.mock("./shell/useKeptTyping", () => ({
  useKeptTyping: () => ({
    keptTyping: [],
    settled: true,
    failure: null,
    retry: () => undefined,
    dismiss: async () => undefined,
  }),
}));
vi.mock("./orphanedDrafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./orphanedDrafts")>()),
  loadLiveDraftRecovery: async () => undefined,
}));
vi.mock("./collections/recordFieldWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./collections/recordFieldWrites")>();
  mocks.writeAccess.mockImplementation(actual.setCollectionFieldWriteAccess);
  return { ...actual, setCollectionFieldWriteAccess: mocks.writeAccess };
});

const ID = "share-workspace";
const VIEW_SHARE: WorkspaceSummary = {
  workspaceId: ID,
  rootPath: "C:/shares/plan",
  kind: "shared",
  mode: "local-first",
  shareView: {
    shareId: "share-1",
    recipientUserId: "user-2",
    granterEmail: "granter@dohc.test",
    sharerName: "Grace",
    access: "view",
  },
};
const withShare = (shareView: Partial<NonNullable<WorkspaceSummary["shareView"]>>) => ({
  ...VIEW_SHARE,
  shareView: { ...VIEW_SHARE.shareView!, ...shareView },
});
const NO_EDIT = "This share does not have Edit access.";

const fakes = new Map<string, ReturnType<typeof vi.fn>>();
const cloudListeners = new Set<(event: { phase: "changing" | "ready" }) => void>();
let files = ["Notes.md", "Plan/Board.excalidraw"];
const UNCHANGED = (_payload: RefreshSharedViewPayload) =>
  ({
    ok: true,
    status: "unchanged",
    changedPaths: 0,
    excludedPaths: [],
    unjournalablePaths: [],
    refusedOps: 0,
    refusedDetail: null,
  }) satisfies RefreshSharedViewResult;
let refreshResult: (payload: RefreshSharedViewPayload) => RefreshSharedViewResult = UNCHANGED;
function canvasLayout<Card>(id: string, cards: Card[], title = "Print fair") {
  return { version: 1, id, title, channelName: title + " room", roomId: "room-1", cards };
}
function canvasText(layout: unknown) {
  return { text: JSON.stringify(layout), truncated: false, contentHash: "h1" };
}
function showDataset(datasetId: string, datasetPath: string, tableId: string, name: string) {
  fake("dataset").mockResolvedValue({
    kind: "list",
    datasets: [{ datasetId, datasetPath, tables: [{ tableId, name }] }],
    nextCursor: null,
  });
}
const known: Record<string, (...args: never[]) => unknown> = {
  openWorkspace: async () => ({}),
  fileTokens: async ({ paths }: { paths: string[] }) => ({ tokens: paths.map(() => "1") }),
  listWorkspaceFiles: async () => ({
    files: files.map((path) => ({ path, kind: "file" })),
    visibility: { status: "ready", rules: [] },
  }),
  dataset: async () => ({ kind: "list", datasets: [], nextCursor: null }),
  cloudStatus: async () => ({ connected: false }),
  checkSharedViewAccess: async () => ({ status: "unverified" }),
  sharedRoom: async () => ({ room: null }),
  refreshSharedView: async (payload: RefreshSharedViewPayload) => refreshResult(payload),
  onCloudSessionChanged: (listener: (event: { phase: "changing" | "ready" }) => void) => {
    cloudListeners.add(listener);
    return () => cloudListeners.delete(listener);
  },
  getWorkspaceSettings: async () => ({
    settings: { privacy: { confirmExternalLinks: false } },
    source: "default",
  }),
};
function fake(name: string) {
  let fn = fakes.get(name);
  if (!fn) {
    fn = vi.fn(
      known[name] ?? (name.startsWith("on") ? () => () => undefined : async () => undefined),
    );
    fakes.set(name, fn);
  }
  return fn;
}
const called = (name: string) => fake(name).mock.calls;

function show(
  workspace: WorkspaceSummary,
  activation?: { id: number; target: NoticeTarget },
  onActivationHandled?: (id: number) => void,
) {
  return (
    <SharedWorkspaceView
      workspace={workspace}
      workspaces={[workspace]}
      refreshWorkspaceRegistry={async () => [workspace]}
      {...(activation ? { activation } : {})}
      {...(onActivationHandled ? { onActivationHandled } : {})}
    />
  );
}
const inspector = () => screen.getByTestId("inspector");
// What a page asks before it blames a lost connection.
function EditStands() {
  const ask = useContext(ShareEditStands);
  const [answer, setAnswer] = useState<boolean | null>(null);
  return (
    <button type="button" onClick={() => void ask?.().then(setAnswer)}>
      {answer === null ? "Edit stands?" : `Edit stands: ${answer}`}
    </button>
  );
}

beforeEach(() => {
  fakes.clear();
  mocks.collectionProps = null;
  cloudListeners.clear();
  files = ["Notes.md", "Plan/Board.excalidraw"];
  refreshResult = UNCHANGED;
  mocks.writeAccess.mockClear();
  window.dohcDesktop = new Proxy(
    {},
    { get: (_target, name: string) => (name === "platform" ? "win32" : fake(name)) },
  ) as typeof window.dohcDesktop;
});
afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

it("opens a View share read-only, refuses Collection writes and creates nothing", async () => {
  render(show(VIEW_SHARE));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  expect(inspector().dataset.editable).toBe("false");
  const banner = screen.getByTestId("shared-view-banner");
  expect(banner.dataset.access).toBe("view");
  expect(banner.textContent).toContain(
    "Shared view from Grace (granter@dohc.test), read-only. Ask granter@dohc.test for changes.",
  );
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, NO_EDIT);
  expect(called("openWorkspace")).toEqual([[{ workspaceId: ID }]]);
  for (const name of ["createWorkspaceFolder", "createWorkspaceFile", "createChatChannel"])
    expect(called(name)).toEqual([]);
});

// A saved version is a fixed copy of its files and carries none of their comments.
it("shows a saved version's files without comments, and names it in the banner", async () => {
  fake("listFileComments").mockResolvedValue({
    fileObjectId: null,
    canComment: false,
    comments: [],
  });
  render(show(withShare({ access: "comment" })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  expect(await screen.findByTestId("file-comments-toggle")).toBeTruthy();
  expect(called("listFileComments").length).toBeGreaterThan(0);
  expect(screen.getByTestId("shared-view-banner").textContent).toContain("You can comment.");

  for (const access of ["view", "comment", "edit"] as const) {
    cleanup();
    fake("listFileComments").mockClear();
    render(show(withShare({ access, savedVersion: true })));
    fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
    expect(inspector().dataset.path).toBe("Notes.md");
    expect(screen.queryByTestId("file-comments-toggle")).toBeNull();
    expect(called("listFileComments")).toEqual([]);
    const banner = screen.getByTestId("shared-view-banner");
    expect(banner.dataset.access).toBe(access);
    if (access === "edit") {
      // Edit keeps its words beside Send changes.
      expect(within(banner).getByText("Edit")).toBeTruthy();
      expect(within(banner).queryByText("Saved version")).toBeNull();
      expect(banner.textContent).toContain(
        "Shared view from Grace (granter@dohc.test). Pages and lists send automatically.",
      );
      continue;
    }
    expect(within(banner).getByText("Saved version")).toBeTruthy();
    expect(within(banner).queryByText(access === "view" ? "View" : "Comment")).toBeNull();
    expect(banner.textContent).toContain(
      "Shared view from Grace (granter@dohc.test), read-only. Ask granter@dohc.test for changes.",
    );
    expect(banner.textContent).not.toContain("You can comment");
  }
});

it("lets an Edit share write and takes writes back as the share narrows, ends or breaks", async () => {
  const view = render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  expect(inspector().dataset.editable).toBe("true");
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, null);

  view.rerender(show(withShare({ access: "view" })));
  expect(inspector().dataset.editable).toBe("false");
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(
    ID,
    "Your access to this share changed. Ask for Edit access, then return to this window.",
  );

  view.rerender(show(withShare({ access: "edit", ended: true })));
  expect(inspector().dataset.editable).toBe("false");
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, "Your access to this share ended.");

  view.rerender(show(withShare({ access: "edit", damaged: true, recipientUserId: undefined })));
  expect(inspector().dataset.editable).toBe("false");
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(
    ID,
    expect.stringContaining("This share must be reopened."),
  );
});

it("takes writes back as soon as an access check reads a lower level", async () => {
  fake("checkSharedViewAccess").mockResolvedValue({ status: "current", access: "comment" });
  render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  await waitFor(() => expect(inspector().dataset.editable).toBe("false"));
  expect(screen.getByTestId("shared-view-banner").dataset.access).toBe("comment");
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, expect.stringContaining("changed"));
});

it("knows Edit still stands for someone whose edits reach only some folders", async () => {
  fake("checkSharedViewAccess").mockResolvedValue({ status: "current", access: "view" });
  render(show(withShare({ access: "view", membership: true, canSendChanges: true })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit stands?" }));
  expect(await screen.findByText("Edit stands: true")).toBeTruthy();
});

it("says who changed this person's access and to what, once for each change", async () => {
  fake("checkSharedViewAccess").mockResolvedValue({ status: "current", access: "view" });
  const view = render(show(withShare({ access: "edit" })));
  const notices = () => screen.queryByTestId("notices")?.textContent ?? "";
  await waitFor(() => expect(notices()).toContain("Grace changed your access to View."));
  expect(screen.getByTestId("shared-view-banner").dataset.access).toBe("view");
  // The registry then says the same, which is no second change.
  view.rerender(show(withShare({ access: "view" })));
  await act(async () => undefined);
  expect(notices().split("changed your access")).toHaveLength(2);
});

it.each(["manual", "follow-up"])(
  "keeps Refresh disabled when the %s refresh finishes first",
  async (first) => {
    const opening = Promise.withResolvers<RefreshSharedViewResult>();
    const manual = Promise.withResolvers<RefreshSharedViewResult>();
    const follow = Promise.withResolvers<RefreshSharedViewResult>();
    fake("refreshSharedView")
      .mockReturnValueOnce(opening.promise)
      .mockReturnValueOnce(manual.promise)
      .mockReturnValueOnce(follow.promise);
    fake("checkSharedViewAccess").mockResolvedValue({
      status: "current",
      access: "view",
      relayStatesMore: true,
    });
    render(show(VIEW_SHARE));
    await screen.findByRole("button", { name: "Notes.md" });
    const refresh = screen.getByRole<HTMLButtonElement>("button", { name: "Refresh" });
    expect(refresh.disabled).toBe(false);
    fireEvent.click(refresh);
    expect(refresh.disabled).toBe(true);
    const unchanged = UNCHANGED({ workspaceId: ID });
    await act(async () => opening.resolve({ ...unchanged, held: true, probed: true }));
    expect(called("refreshSharedView").map(([input]) => input.trigger)).toEqual([
      "held",
      "manual",
      "manual",
    ]);
    const [earlier, later] = first === "manual" ? [manual, follow] : [follow, manual];
    await act(async () => earlier.resolve(unchanged));
    expect(refresh.disabled).toBe(true);
    await act(async () => later.reject(new Error("offline")));
    expect(refresh.disabled).toBe(false);
  },
);

it.each([
  ["opening", "edit"],
  ["activity", "edit"],
  ["activity", "view"],
] as const)(
  "checks a level change on the %s pull from %s even when no files changed",
  async (source, access) => {
    const activity = new Set<(event: { workspaceId: string; pullShare: true }) => void>();
    fake("onWorkspaceActivity").mockImplementation((listener) => {
      activity.add(listener);
      return () => activity.delete(listener);
    });
    const unchanged = UNCHANGED({ workspaceId: ID });
    const changed = Promise.withResolvers<RefreshSharedViewResult>();
    if (source === "activity") fake("refreshSharedView").mockResolvedValueOnce(unchanged);
    fake("refreshSharedView").mockReturnValueOnce(changed.promise);
    fake("checkSharedViewAccess")
      .mockResolvedValueOnce({ status: "current", access })
      .mockResolvedValueOnce(
        access === "view"
          ? { status: "current", access, relayStatesMore: true }
          : { status: "current", access: "comment" },
      );
    render(show(withShare({ access })));
    fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
    await waitFor(() => expect(inspector().dataset.editable).toBe(String(access === "edit")));
    if (source === "activity") {
      act(() => {
        for (const listener of activity) listener({ workspaceId: ID, pullShare: true });
      });
    }
    await act(async () => changed.resolve({ ...unchanged, probed: true, levelChanged: true }));
    if (access === "view") {
      // Only a full refresh can confirm a raise. The check itself grants nothing.
      expect(called("refreshSharedView")).toContainEqual([{ workspaceId: ID, trigger: "manual" }]);
      expect(screen.getByTestId("shared-view-banner").dataset.access).toBe("view");
    } else {
      expect(screen.getByTestId("shared-view-banner").dataset.access).toBe("comment");
    }
    expect(inspector().dataset.editable).toBe("false");
    expect(inspector().dataset.share).toBe("0");
    expect(called("listWorkspaceFiles")).toHaveLength(1);
  },
);

it("says a Refresh is still bringing a large file, and not that it failed", async () => {
  refreshResult = () => ({
    ok: false,
    changedPaths: 0,
    errorKind: "file-arriving",
    errorMessage: "A large shared file is still downloading.",
  });
  render(show(VIEW_SHARE));
  await screen.findByRole("button", { name: "Notes.md" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText(/still downloading/u)).toBeTruthy();
  expect(screen.queryByText(/could not refresh/u)).toBeNull();
});

it("selects the file an activation names", async () => {
  const handled = vi.fn();
  const view = render(
    show(VIEW_SHARE, { id: 1, target: { to: "file", path: "Plan/Board.excalidraw" } }, handled),
  );
  await screen.findByRole("button", { name: "Notes.md" });
  expect(inspector().dataset.path).toBe("Plan/Board.excalidraw");
  expect(handled).toHaveBeenCalledWith(1);
  fireEvent.click(screen.getByRole("button", { name: "Notes.md" }));
  view.rerender(
    show(VIEW_SHARE, { id: 2, target: { to: "file", path: "Plan/Board.excalidraw" } }, handled),
  );
  await waitFor(() => expect(inspector().dataset.path).toBe("Plan/Board.excalidraw"));
  expect(handled).toHaveBeenCalledWith(2);
});

it("opens a section link at that section, and the next open at the top", async () => {
  files = ["Notes.md", "Steps.md"];
  render(show(VIEW_SHARE, { id: 1, target: { to: "file", path: "Notes.md" } }));
  await screen.findByRole("button", { name: "Notes.md" });
  fireEvent.click(screen.getByRole("button", { name: "Follow section link" }));
  await waitFor(() => expect(inspector().dataset.path).toBe("Steps.md"));
  expect(inspector().dataset.heading).toBe("plan");
  fireEvent.click(screen.getByRole("button", { name: "Notes.md" }));
  fireEvent.click(screen.getByRole("button", { name: "Steps.md" }));
  await waitFor(() => expect(inspector().dataset.path).toBe("Steps.md"));
  expect(inspector().dataset.heading).toBeUndefined();
});

it("only reads a copy left from a membership, and says why, before any check", async () => {
  fake("cloudStatus").mockResolvedValue({
    connected: true,
    email: "member@dohc.test",
    joinedBySignedInAccount: true,
  });
  for (const ended of [false, true]) {
    const view = render(
      show(withShare({ access: "edit", membership: true, canSendChanges: true, ended })),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
    await waitFor(() => expect(called("cloudStatus").length).toBeGreaterThan(0));
    const words = "Your membership ended. This copy stays on this computer.";
    expect(inspector().dataset.editable).toBe("false");
    expect(inspector().dataset.level).toBe("Read-only");
    expect(inspector().getAttribute("title")).toBe(words);
    expect(screen.getByTestId("shared-view-banner").textContent).toContain(words);
    expect(screen.queryByTestId("shared-view-send-changes")).toBeNull();
    expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, "Your membership ended.");
    view.unmount();
  }
});

const RECIPIENT = { connected: true, email: "me@dohc.test", joinedBySignedInAccount: true };
const ANOTHER = { connected: true, email: "other@dohc.test", joinedBySignedInAccount: false };
const sessionChanged = (phase: "changing" | "ready" = "ready") =>
  act(() => {
    for (const listener of cloudListeners) listener({ phase });
  });
const banner = () => screen.getByTestId("shared-view-banner").textContent;

it("reads a received share only while another account is signed in, and edits again when its own returns", async () => {
  let answer!: (value: unknown) => void;
  fake("cloudStatus").mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  // Until this computer says who is signed in.
  expect(called("cloudStatus")).toEqual([[{ workspaceId: ID }]]);
  expect(inspector().dataset.editable).toBe("false");
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, "Checking which account is signed in…");
  await act(async () => answer(RECIPIENT));
  await waitFor(() => expect(inspector().dataset.editable).toBe("true"));
  expect(screen.getByTestId("shared-view-send-changes")).toBeTruthy();

  fake("cloudStatus").mockResolvedValue(ANOTHER);
  sessionChanged();
  await waitFor(() => expect(inspector().dataset.editable).toBe("false"));
  const refusal =
    "This computer is signed in as other@dohc.test, not the account the owner invited.";
  expect(banner()).toContain(`${refusal} This copy is read-only until that account signs in.`);
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, refusal);
  expect(screen.queryByTestId("shared-view-send-changes")).toBeNull();

  expect(inspector().dataset.canSwitchAccount).toBe("true");
  fireEvent.click(
    within(screen.getByTestId("shared-view-banner")).getByRole("button", {
      name: "Switch account",
    }),
  );
  const accountDialog = await screen.findByRole("dialog", { name: "Sync and sharing" });
  await within(accountDialog).findByTestId("cloud-connected");
  expect(inspector().dataset.editable).toBe("false");
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Sync and sharing" })).toBeNull(),
  );
  fake("cloudStatus").mockResolvedValue(RECIPIENT);
  sessionChanged();
  await waitFor(() => expect(inspector().dataset.editable).toBe("true"));
  expect(banner()).not.toContain("other@dohc.test");
  expect(screen.queryByRole("button", { name: "Switch account" })).toBeNull();
  expect(mocks.writeAccess).toHaveBeenLastCalledWith(ID, null);
});

it.each([
  ["another account was signed in", async () => ANOTHER],
  ["the first account check failed", async () => Promise.reject(new Error("unreadable"))],
])("opens a list once the account the share came to is back, after %s", async (_why, first) => {
  files = [...files, "Volunteers/dataset.json"];
  fake("cloudStatus").mockImplementation(first);
  fake("dataset").mockRejectedValue(new Error("another account"));
  render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "Volunteers/dataset.json" }));
  await waitFor(() => expect(called("cloudStatus").length).toBe(1));

  // The new sign-in is saved, but main can't read lists with it yet.
  fake("cloudStatus").mockResolvedValue(RECIPIENT);
  sessionChanged("changing");
  await act(async () => undefined);
  expect(screen.queryByTestId("collection")).toBeNull();

  showDataset("ds", "Volunteers/dataset.json", "people", "Volunteers");
  sessionChanged();
  expect((await screen.findByTestId("collection")).dataset.path).toBe("Volunteers/dataset.json");
});

it("keeps the last answer when a later account check is slow or fails", async () => {
  let late!: (value: unknown) => void;
  fake("cloudStatus")
    .mockResolvedValueOnce(RECIPIENT)
    .mockImplementationOnce(() => new Promise((resolve) => (late = resolve)))
    .mockResolvedValueOnce(ANOTHER)
    .mockRejectedValueOnce(new Error("relay unreachable"));
  render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  await waitFor(() => expect(inspector().dataset.editable).toBe("true"));
  sessionChanged();
  expect(inspector().dataset.editable).toBe("true");
  sessionChanged();
  await waitFor(() => expect(inspector().dataset.editable).toBe("false"));
  // An earlier check that answers late changes nothing.
  await act(async () => late(RECIPIENT));
  expect(inspector().dataset.editable).toBe("false");
  sessionChanged();
  await waitFor(() =>
    expect(screen.getByTestId("notices").textContent).toContain(
      "dohc could not check which account is signed in.",
    ),
  );
  expect(inspector().dataset.editable).toBe("false");
});

it("asks for a damaged copy to be opened again, whoever is signed in", async () => {
  fake("cloudStatus").mockResolvedValue(ANOTHER);
  render(show(withShare({ access: "edit", damaged: true, recipientUserId: undefined })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  await waitFor(() => expect(called("cloudStatus").length).toBeGreaterThan(0));
  await act(async () => undefined);
  expect(banner()).toContain("This share must be reopened.");
  expect(banner()).not.toContain("other@dohc.test");
});

it("lets the person who received a share edit when the first account check fails", async () => {
  fake("cloudStatus").mockRejectedValue(new Error("relay unreachable"));
  render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "Notes.md" }));
  await waitFor(() => expect(inspector().dataset.editable).toBe("true"));
  // Trying again doesn't take editing back while it waits.
  let retried!: (value: unknown) => void;
  fake("cloudStatus").mockImplementationOnce(() => new Promise((resolve) => (retried = resolve)));
  sessionChanged();
  expect(inspector().dataset.editable).toBe("true");
  await act(async () => retried(ANOTHER));
  await waitFor(() => expect(inspector().dataset.editable).toBe("false"));
});

it("surfaces skippedOutsideShare and morePending when sending share changes", async () => {
  fake("submitShareChanges").mockResolvedValue({
    ok: true,
    submitted: 0,
    capturedLocalChanges: 0,
    skippedOutsideShare: 2,
    morePending: true,
  });
  render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  fireEvent.click(screen.getByTestId("shared-view-send-changes"));

  const skipped = await screen.findByTestId("share-changes-skipped");
  expect(skipped.textContent).toContain(
    "2 files were not sent because they are outside this share.",
  );
  expect(skipped.textContent).toContain("More changes are waiting.");
  const noticesText = screen.getByTestId("notices").textContent ?? "";
  expect(noticesText).toContain("2 files were not sent");
  fake("submitShareChanges").mockRejectedValue(new Error("Lost reply"));
  fireEvent.click(screen.getByTestId("shared-view-send-changes"));
  await screen.findByText(/Delivery unconfirmed/);
  expect(skipped.textContent).toContain("2 files were not sent");
  expect(skipped.textContent).not.toContain("More changes are waiting.");
  expect(screen.getByTestId("notices").textContent).not.toContain("More changes are waiting.");
});

it("shows skipped updates from a background pull and dismisses just that generation", async () => {
  const view = render(show(VIEW_SHARE));
  await screen.findByRole("button", { name: "Notes.md" });
  const skippedOps = {
    generation: 2,
    more: 0,
    ops: [
      {
        originId: "sender",
        originSeq: 1,
        opKind: "write",
        code: "share-boundary-violation",
        detail: "Outside this share.",
        atMs: 1,
      },
    ],
  };
  const warning = /dohc skipped 1 update outside this share/;
  view.rerender(show(withShare({ skippedOps })));
  expect(await screen.findByText(warning)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(called("dismissShareSkips")).toEqual([[{ workspaceId: ID, generation: 2 }]]);
  view.rerender(show(withShare({ skippedOps: { ...skippedOps, acknowledgedGeneration: 2 } })));
  expect(screen.queryByText(warning)).toBeNull();
  view.rerender(
    show(withShare({ skippedOps: { ...skippedOps, acknowledgedGeneration: 2, generation: 3 } })),
  );
  expect(await screen.findByText(warning)).toBeTruthy();
});

it("dismisses only the current set of unconfirmed share changes", async () => {
  const view = render(show(withShare({ unsavedPaths: ["Notes.md"] })));
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss row" }));
  expect(called("dismissShareCaptureNotice")).toEqual([
    [
      {
        workspaceId: ID,
        shareId: "share-1",
        key: JSON.stringify({ paths: ["Notes.md"], unchecked: false, checked: 0, ended: false }),
      },
    ],
  ]);
  expect(screen.queryByRole("button", { name: "Dismiss row" })).toBeNull();
  view.rerender(show(withShare({ unsavedPaths: ["Plan/Board.excalidraw"] })));
  expect(await screen.findByRole("button", { name: "Dismiss row" })).toBeTruthy();
});

it("restores a failed dismissal until a newer set of changes arrives", async () => {
  const dismiss = fake("dismissShareCaptureNotice").mockRejectedValueOnce(new Error("busy"));
  const view = render(show(withShare({ unsavedPaths: ["Unsaved.md"] })));
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss row" }));
  const failed = /could not dismiss this Notice/;
  await waitFor(() => expect(screen.getByTestId("notices").textContent).toMatch(failed));
  const pending = Promise.withResolvers<void>();
  dismiss.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss row" }));
  expect(dismiss).toHaveBeenCalledTimes(2);
  view.rerender(show(withShare({ unsavedPaths: ["New.md"] })));
  await act(async () => pending.reject(new Error("busy")));
  expect(screen.getByTestId("notices").textContent).not.toMatch(failed);
  expect(screen.getAllByRole("button", { name: "Dismiss row" })).toHaveLength(1);
});

it("keeps an unconfirmed warning on return if its previous dismissal fails", async () => {
  const pending = Promise.withResolvers<void>();
  fake("dismissShareCaptureNotice").mockReturnValueOnce(pending.promise);
  const workspace = withShare({ unsavedPaths: ["Pending.md"] });
  const original = render(show(workspace));
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss row" }));
  original.unmount();
  render(show(workspace));
  await act(async () => pending.reject(new Error("busy")));
  expect(await screen.findByRole("button", { name: "Dismiss row" })).toBeTruthy();
});

it("restores a dismissed file failure from the shared banner", async () => {
  fake("listMyShareChanges").mockResolvedValue({ proposals: [] });
  render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  act(() => reportTextSave(ID, "Notes.md", { retry: () => false }));
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss row" }));
  expect(screen.queryByTestId("notices")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /File save failed/ }));
  const notices = await screen.findByTestId("notices");
  expect(notices.dataset.open).toBe("1");
  fireEvent.click(screen.getByRole("button", { name: "Open row" }));
  await waitFor(() => expect(inspector().dataset.path).toBe("Notes.md"));
  // Replaying a previous open request here moves focus out of the editor.
  act(() => reportTextSave(ID, "Notes.md", null, "Recovered"));
  expect(screen.queryByTestId("notices")).toBe(notices);
  expect(notices.dataset.open).toBe("1");
  act(() => reportTextSave(ID, "Notes.md", { retry: () => false }));
  expect(screen.getByTestId("notices")).toBe(notices);
  expect(notices.dataset.open).toBe("1");
  fireEvent.click(screen.getByRole("button", { name: /File save failed/ }));
  expect(notices.dataset.open).toBe("2");
});

it("clears a local save after Send confirms no file changes are waiting", async () => {
  fake("submitShareChanges").mockResolvedValue({
    ok: true,
    submitted: 0,
    capturedLocalChanges: 0,
    skippedOutsideShare: 0,
    morePending: false,
  });
  render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  act(() => reportTextSave(ID, "Plan.txt", null, "Original"));
  expect(screen.getByText(/File saved on this computer/)).toBeTruthy();
  fireEvent.click(screen.getByTestId("shared-view-send-changes"));
  await waitFor(() => expect(screen.queryByText(/File saved on this computer/)).toBeNull());
});

it("keeps earlier declines visible beside the latest mixed result", async () => {
  fake("listMyShareChanges").mockResolvedValue({
    proposals: [
      { proposalId: "a", state: "declined", files: 1, createdAtMs: 100 },
      { proposalId: "b", state: "declined", files: 2, accepted: 1, createdAtMs: 300 },
    ],
  });
  render(show(withShare({ access: "view" })));
  await screen.findByText(/Latest proposal .*1 of 2 files accepted.*rest declined/i);
  expect(screen.getByTestId("shared-view-banner").textContent).toContain(
    "1 earlier proposal with declined files",
  );
});

it("installs ExternalLinkConfirm in SharedWorkspaceView", async () => {
  render(show(VIEW_SHARE));
  await screen.findByRole("button", { name: "Notes.md" });

  let decision: boolean | undefined;
  const pending = confirmExternalOpen("https://example.com").then((allowed) => {
    decision = allowed;
  });
  const dialog = await screen.findByTestId("external-link-confirm");
  expect(dialog.textContent).toContain("https://example.com");
  fireEvent.click(screen.getByTestId("external-link-confirm-cancel"));
  await pending;
  expect(decision).toBe(false);
});

it("renders document Collections in SharedWorkspaceView with readOnly policy and canonical record creation", async () => {
  files = ["Notes.md", "tasks/collection.yaml"];
  fake("createCollectionRecord").mockResolvedValue({
    path: "tasks/Ship it.md",
    recordId: "rec_share_42",
    delivery: "accepted",
  });
  const view = render(show(VIEW_SHARE));
  fireEvent.click(await screen.findByRole("button", { name: "tasks/collection.yaml" }));

  const docCollection = await screen.findByTestId("doc-collection");
  expect(docCollection.dataset.path).toBe("tasks");
  expect(mocks.collectionProps?.canSendChanges).toBe(false);
  expect(docCollection.dataset.readonly).toBe("true");
  expect(docCollection.dataset.received).toBe("true");
  expect(docCollection.dataset.recordsOnly).toBe("false");

  // Toggle View schema switches to FileInspector, then back to Collection view.
  fireEvent.click(screen.getByRole("button", { name: "View schema" }));
  expect(inspector().dataset.path).toBe("tasks/collection.yaml");
  fireEvent.click(screen.getByRole("button", { name: "Collection view" }));
  expect(await screen.findByTestId("doc-collection")).toBeTruthy();

  // Edit share renders writable Collection and creates records through bridge().createCollectionRecord.
  view.rerender(show({ ...withShare({ access: "edit" }), workspaceId: "share-edit-col" }));
  fireEvent.click(await screen.findByRole("button", { name: "tasks/collection.yaml" }));
  await waitFor(() => expect(screen.getByTestId("doc-collection").dataset.readonly).toBe("false"));
  expect(mocks.collectionProps?.canSendChanges).toBe(true);
  const created = vi.fn();
  await act(async () => {
    await mocks.collectionProps?.onNewRecord?.("tasks", created, {
      title: "Ship it",
      open: false,
    });
  });
  expect(called("createCollectionRecord")).toEqual([
    [
      {
        workspaceId: "share-edit-col",
        collectionPath: "tasks",
        name: "Ship it",
        recordId: undefined,
      },
    ],
  ]);
  expect(created).toHaveBeenCalledWith(expect.objectContaining({ recordId: "rec_share_42" }));
});

// What each Notice target kind does in a shared view: it opens a file,
// Collection, or folder of this share, says why it cannot, or both. A new
// kind fails to compile here until the shared view decides.
const CANNOT_HERE = "dohc cannot open this from this shared view yet.";
const NO_CHAT_HERE = "dohc cannot open chat messages from this shared view yet.";
type SharedOpens = { file: string } | { collection: string } | { filter: string };
const SHARED_TARGETS: {
  [K in NoticeTarget["to"]]: {
    target: Extract<NoticeTarget, { to: K }>;
    opens?: SharedOpens;
    says?: string;
  };
} = {
  file: { target: { to: "file", path: "Notes.md" }, opens: { file: "Notes.md" } },
  folder: { target: { to: "folder", path: "tasks" }, opens: { filter: "tasks" } },
  collection: { target: { to: "collection", path: "tasks" }, opens: { collection: "tasks" } },
  "automation-controls": {
    target: {
      to: "automation-controls",
      automation: "triage",
      sharedFile: "tasks/automations.yaml",
    },
    opens: { file: "tasks/automations.yaml" },
    says: "dohc cannot open automation controls from this shared view yet; opened its file instead.",
  },
  chat: { target: { to: "chat", thread: "thread-1", message: "msg-1" }, says: NO_CHAT_HERE },
  "chat-channel": { target: { to: "chat-channel", channel: "chan-1" }, says: NO_CHAT_HERE },
  "thread-widget": {
    target: { to: "thread-widget", canvas: "canvas-1", link: "link-1" },
    says: CANNOT_HERE,
  },
  automation: { target: { to: "automation", automation: "triage" }, says: CANNOT_HERE },
  "share-changes": { target: { to: "share-changes", proposalId: "proposal-1" }, says: CANNOT_HERE },
  "sharing-declined": {
    target: { to: "sharing-declined", versionId: "main", objectId: "object-1" },
    says: CANNOT_HERE,
  },
  history: { target: { to: "history" }, says: CANNOT_HERE },
  "history-change": {
    target: { to: "history-change", moment: "moment-1", path: "Notes.md" },
    says: CANNOT_HERE,
  },
  conflicts: { target: { to: "conflicts" }, says: CANNOT_HERE },
  "sync-settings": { target: { to: "sync-settings" }, says: CANNOT_HERE },
  "server-connection": { target: { to: "server-connection" }, says: CANNOT_HERE },
  "privacy-settings": { target: { to: "privacy-settings" }, says: CANNOT_HERE },
  "agents-settings": { target: { to: "agents-settings", agent: "agent-7" }, says: CANNOT_HERE },
  "automations-settings": { target: { to: "automations-settings" }, says: CANNOT_HERE },
};

it.each(Object.entries(SHARED_TARGETS))(
  "opens a %s Notice target inside this shared view, or says why it cannot",
  async (_kind, { target, opens, says }) => {
    files = ["Notes.md", "tasks/collection.yaml", "tasks/automations.yaml"];
    const handled = vi.fn();
    render(show(VIEW_SHARE, { id: 1, target }, handled));
    await screen.findByRole("button", { name: "tasks/automations.yaml" });
    expect(handled).toHaveBeenCalledWith(1);
    if (opens && "file" in opens)
      await waitFor(() => expect(inspector().dataset.path).toBe(opens.file));
    if (opens && "collection" in opens)
      await waitFor(() =>
        expect(screen.getByTestId("doc-collection").dataset.path).toBe(opens.collection),
      );
    if (opens && "filter" in opens)
      expect(screen.getByLabelText<HTMLInputElement>("Filter files").value).toBe(opens.filter);
    if (says !== undefined)
      await waitFor(() => expect(screen.getByTestId("notices").textContent).toContain(says));
    else expect(screen.queryByText(/dohc cannot open/)).toBeNull();
    expect(called("switchWorkspace")).toHaveLength(0);
  },
);

it("opens the file a Notice row is about, inside this shared view", async () => {
  let saveState: ((event: unknown) => void) | null = null;
  fake("onEngineYDocSaveState").mockImplementation((listener: (event: unknown) => void) => {
    saveState = listener;
    return () => undefined;
  });
  render(show(VIEW_SHARE));
  await screen.findByRole("button", { name: "Notes.md" });
  expect(screen.queryByTestId("inspector")).toBeNull();
  act(() =>
    saveState?.({
      workspaceId: ID,
      path: "Plan/Board.excalidraw",
      sessionId: "s1",
      textRemoved: { text: "gone" },
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Open row" }));
  await waitFor(() => expect(inspector().dataset.path).toBe("Plan/Board.excalidraw"));
  expect(called("switchWorkspace")).toHaveLength(0);
});

it("opens root-level collection.yaml as a regular file in FileInspector", async () => {
  files = ["collection.yaml", "Notes.md"];
  render(show(VIEW_SHARE));
  fireEvent.click(await screen.findByRole("button", { name: "collection.yaml" }));
  expect(inspector().dataset.path).toBe("collection.yaml");
  expect(screen.queryByTestId("doc-collection")).toBeNull();
});

it("follows dataset pagination and switches tables in multi-table shared datasets", async () => {
  files = ["shop/dataset.json", "Notes.md"];
  fake("dataset")
    .mockResolvedValueOnce({
      kind: "list",
      datasets: [
        {
          datasetId: "ds-1",
          datasetPath: "other/dataset.json",
          tables: [{ tableId: "t1", name: "Other" }],
        },
      ],
      nextCursor: "cursor-page-2",
    })
    .mockResolvedValueOnce({
      kind: "list",
      datasets: [
        {
          datasetId: "ds-2",
          datasetPath: "shop/dataset.json",
          tables: [
            { tableId: "items", name: "Items" },
            { tableId: "orders", name: "Orders" },
          ],
        },
      ],
      nextCursor: null,
    });

  render(show(VIEW_SHARE));
  fireEvent.click(await screen.findByRole("button", { name: "shop/dataset.json" }));
  const view = await screen.findByTestId("collection");
  expect(view.dataset.path).toBe("shop/dataset.json");
  expect(view.dataset.table).toBe("items");
  expect(called("dataset")).toEqual([
    [{ workspaceId: ID, action: "list", limit: 50 }],
    [{ workspaceId: ID, action: "list", limit: 50, after: "cursor-page-2" }],
  ]);

  fireEvent.click(screen.getByRole("tab", { name: "Orders" }));
  expect(screen.getByTestId("collection").dataset.table).toBe("orders");
});

it("opens a Collection that arrives while the view is open as a Collection", async () => {
  const activity = new Set<(event: { workspaceId?: string; paths?: string[] }) => void>();
  fake("onWorkspaceActivity").mockImplementation(
    (listener: (event: { workspaceId?: string; paths?: string[] }) => void) => {
      activity.add(listener);
      return () => activity.delete(listener);
    },
  );
  render(show(VIEW_SHARE));
  await screen.findByRole("button", { name: "Notes.md" });
  await waitFor(() => expect(activity.size).toBeGreaterThan(0));

  files = [...files, "Volunteers/dataset.json"];
  showDataset("ds-new", "Volunteers/dataset.json", "people", "Volunteers");
  act(() => {
    for (const listener of activity)
      listener({ workspaceId: ID, paths: ["Volunteers/dataset.json"] });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Volunteers/dataset.json" }));
  const view = await screen.findByTestId("collection");
  expect(view.dataset.path).toBe("Volunteers/dataset.json");
  expect(screen.queryByTestId("inspector")).toBeNull();
});

it("opens a Collection that a Refresh pulled in as a Collection", async () => {
  refreshResult = (payload) => ({
    ...UNCHANGED(payload),
    status: payload.trigger === "manual" ? "updated" : "unchanged",
    changedPaths: payload.trigger === "manual" ? 3 : 0,
  });
  render(show(VIEW_SHARE));
  await screen.findByRole("button", { name: "Notes.md" });
  files = [...files, "Volunteers/dataset.json"];
  showDataset("ds-new", "Volunteers/dataset.json", "people", "Volunteers");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  fireEvent.click(await screen.findByRole("button", { name: "Volunteers/dataset.json" }));
  expect((await screen.findByTestId("collection")).dataset.path).toBe("Volunteers/dataset.json");
});

it("opens a list the canvas share includes on its widget, and leaves how it is set up to the owner", async () => {
  const canvasId = crypto.randomUUID();
  const folder = `canvas-${canvasId}`;
  const ref = (letter: string) => letter.repeat(43);
  const cards = ["T", "U"].map((letter, n) => ({
    id: crypto.randomUUID(),
    reference: ref(letter),
    z: 1,
    bounds: { x: n * 500, y: 0, width: 400, height: 300 },
  }));
  files = [`${folder}/canvas.dohc.json`, "Tasks/collection.yaml", "Tasks/Ship.md"];
  fake("readWorkspaceText").mockResolvedValue(canvasText(canvasLayout(canvasId, cards, "Fair")));
  fake("describeWorkReferences").mockImplementation(async (input: { references: string[] }) => ({
    links: input.references.map((reference) => ({
      reference,
      // The second widget's list isn't in this share, so its reference resolves to nothing.
      open: reference === ref("T") ? { to: "file", path: "Tasks/collection.yaml" } : null,
    })),
  }));
  const share = (access: "view" | "edit") => ({
    ...withShare({ access, collectionFolders: ["Tasks"] }),
    workspaceId: `share-list-${access}`,
  });
  const view = render(show(share("edit")));
  const canvas = await screen.findByRole("region", { name: "Fair" });
  const widget = await within(canvas).findByRole("article", { name: "Tasks" });
  const list = await within(widget).findByTestId("doc-collection");
  expect(list.dataset).toMatchObject({ path: "Tasks", readonly: "false", recordsOnly: "true" });
  const edges = (of: HTMLElement) => of.querySelectorAll("[data-cv-edge]").length;
  expect(edges(widget)).toBeGreaterThan(0);
  expect(edges(within(canvas).getByRole("article", { name: "Not shared" }))).toBe(0);

  // Its definition opens from Files as the same list, and its source can't be edited.
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(await screen.findByRole("button", { name: "Tasks/collection.yaml" }));
  expect((await screen.findByTestId("doc-collection")).dataset).toMatchObject({
    readonly: "false",
    recordsOnly: "true",
  });
  fireEvent.click(screen.getByRole("button", { name: "View schema" }));
  expect(inspector().dataset).toMatchObject({ path: "Tasks/collection.yaml", editable: "false" });
  fireEvent.click(screen.getByRole("button", { name: "Tasks/Ship.md" }));
  expect(inspector().dataset).toMatchObject({ path: "Tasks/Ship.md", editable: "true" });

  view.rerender(show(share("view")));
  const viewed = await screen.findByRole("region", { name: "Fair" });
  await waitFor(() =>
    expect(within(viewed).getByTestId("doc-collection").dataset.readonly).toBe("true"),
  );
  expect(edges(viewed)).toBe(0);
});

it("shows a received canvas's background picture and runs its page only once the person starts it", async () => {
  const canvasId = crypto.randomUUID();
  const folder = `canvas-${canvasId}`;
  const page = `${folder}/canvas.background.html`;
  files = [`${folder}/canvas.dohc.json`, page, `${folder}/canvas.background.png`];
  const layout = canvasLayout(canvasId, [], "Fair");
  fake("readWorkspaceText").mockImplementation(async (input: { relativePath: string }) => ({
    text: input.relativePath === page ? "<p>waves</p>" : JSON.stringify(layout),
    truncated: false,
    contentHash: "h1",
  }));
  fake("visualPreview").mockImplementation(async (input: { action: string }) =>
    input.action === "open"
      ? { kind: "opened", token: "0".repeat(64), url: "http://preview/1" }
      : { kind: "closed" },
  );
  const activity = new Set<(event: { workspaceId: string; paths: string[] }) => void>();
  fake("onWorkspaceActivity").mockImplementation((listener) => {
    activity.add(listener);
    return () => activity.delete(listener);
  });
  const change = (next: string[]) => {
    files = next;
    act(() => activity.forEach((listener) => listener({ workspaceId: ID, paths: [page] })));
  };
  render(show(withShare({ access: "view" })));
  const canvas = await screen.findByRole("region", { name: "Fair" });
  const play = await within(canvas).findByRole("button", { name: "Play background" });
  expect(canvas.querySelector(".cv-backdrop img")?.getAttribute("src")).toContain(
    `${folder}/canvas.background.png`,
  );
  expect(called("visualPreview")).toEqual([]);
  expect(called("readWorkspaceText")).not.toContainEqual([{ workspaceId: ID, relativePath: page }]);
  fireEvent.click(play);
  await within(canvas).findByTitle("Canvas background");
  fireEvent.click(within(canvas).getByRole("button", { name: "Stop background" }));
  expect(within(canvas).queryByTitle("Canvas background")).toBeNull();

  // One the owner deletes and writes again waits for another start.
  fireEvent.click(within(canvas).getByRole("button", { name: "Play background" }));
  await within(canvas).findByTitle("Canvas background");
  const [marker] = files;
  change([marker!]);
  await waitFor(() => expect(canvas.querySelector(".cv-backdrop")).toBeNull());
  change([marker!, page]);
  await within(canvas).findByRole("button", { name: "Play background" });
  expect(within(canvas).queryByTitle("Canvas background")).toBeNull();
});

function shareWithArrows() {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const id = crypto.randomUUID();
  const folder = `canvas-${id}`;
  const drawing = `${folder}/Drawing-${id}.excalidraw`;
  const marker = `${folder}/canvas.dohc.json`;
  const card = (letter: string, x: number) => ({
    id: crypto.randomUUID(),
    reference: letter.repeat(43),
    z: 1,
    bounds: { x, y: 0, width: 400, height: 300 },
  });
  const start = card("S", 500);
  const finish = card("F", 0);
  const missing = card("M", 1000);
  const layout = canvasLayout(id, [finish, start, missing]);
  const arrow = (from: string, to: string) =>
    arrowMark([500, 150], [400, 150], {
      customData: {
        dohc: {
          version: 1,
          folder,
          start: { id: from, u: 0, v: 0.5 },
          end: { id: to, u: 1, v: 0.5 },
        },
      },
    });
  // A stale reference points into the route, but its file is no longer in the share.
  const scene = canvasText({
    type: "excalidraw",
    elements: [arrow(missing.id, start.id), arrow(start.id, finish.id)],
  });
  files = [
    marker,
    drawing,
    `${folder}/Start.md`,
    `${folder}/Finish.md`,
    `${folder}/canvas.background.html`,
  ];
  const read = vi.fn(async () => scene);
  fake("readWorkspaceText").mockImplementation(async ({ relativePath }: { relativePath: string }) =>
    relativePath === drawing ? read() : canvasText(layout),
  );
  fake("describeWorkReferences").mockResolvedValue({
    links: [
      { reference: start.reference, open: { to: "file", path: `${folder}/Start.md` } },
      { reference: finish.reference, open: { to: "file", path: `${folder}/Finish.md` } },
      { reference: missing.reference, open: { to: "file", path: `${folder}/Gone.md` } },
    ],
  });
  return { drawing, read, scene };
}

it("follows received arrows offline, skips missing files and never starts the background", async () => {
  const { drawing, read } = shareWithArrows();
  render(show(VIEW_SHARE));
  const launch = await screen.findByRole("button", { name: "Play canvas" });
  const start = screen.getByRole("article", { name: "Start" });
  const finish = screen.getByRole("article", { name: "Finish" });
  expect(read).not.toHaveBeenCalled();
  launch.focus();
  fireEvent.click(launch);
  const dialog = await screen.findByRole("dialog", { name: "Play Print fair" });
  expect(called("readWorkspaceText")).toContainEqual([{ workspaceId: ID, relativePath: drawing }]);
  expect(start.hasAttribute("data-cv-active")).toBe(true);
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  expect(finish.hasAttribute("data-cv-active")).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Route map" }));
  expect(dialog.textContent).not.toContain("Gone");
  fireEvent.click(within(dialog).getByRole("button", { name: "Exit Play" }));
  await waitFor(() => expect(document.activeElement).toBe(launch));
  expect(read).toHaveBeenCalledTimes(1);
  for (const name of ["drawingRead", "visualPreview", "moveSharedWidgets", "writeWorkspaceText"])
    expect(called(name)).toEqual([]);
});

it("drops a late drawing on account change and uses layout order if the next read fails", async () => {
  const { read, scene } = shareWithArrows();
  const held = Promise.withResolvers<typeof scene>();
  read.mockReturnValueOnce(held.promise).mockRejectedValueOnce(new Error("unreadable drawing"));
  const view = render(show(VIEW_SHARE));
  const launch = () => screen.queryByRole("button", { name: "Play canvas" });
  fireEvent.click(await screen.findByRole("button", { name: "Play canvas" }));
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  sessionChanged("changing");
  expect(launch()).toBeNull();
  fake("cloudStatus").mockResolvedValue(ANOTHER);
  sessionChanged();
  await waitFor(() => expect(banner()).toContain("other@dohc.test"));
  expect(launch()).toBeNull();
  await act(async () => held.resolve(scene));
  expect(screen.queryByRole("dialog", { name: "Play Print fair" })).toBeNull();
  fake("cloudStatus").mockResolvedValue(RECIPIENT);
  sessionChanged();
  fireEvent.click(await screen.findByRole("button", { name: "Play canvas" }));
  const dialog = await screen.findByRole("dialog", { name: "Play Print fair" });
  expect(dialog.textContent).toContain("Following the layout");
  expect(document.querySelector("[data-cv-active]")?.textContent).toContain("Finish");
  view.rerender(show(withShare({ ended: true })));
  expect(dialog.isConnected).toBe(false);
  expect(launch()).toBeNull();
});

it("shows a received canvas as arranged, moves only its open widgets and runs none of the owner's content", async () => {
  const canvasId = crypto.randomUUID();
  const folder = `canvas-${canvasId}`;
  const ref = (letter: string) => letter.repeat(43);
  const card = (reference: string, x: number) => ({
    id: crypto.randomUUID(),
    reference,
    z: 1,
    bounds: { x, y: 0, width: 400, height: 300 },
  });
  const url = "https://example.com/stock";
  const layout = canvasLayout(canvasId, [
    card("room", 0),
    card(ref("P"), 500),
    card(ref("H"), 1000),
    card(ref("A"), 1500),
    card(ref("L"), 2000),
    { ...card("browser", 2500), browser: { url } },
    card(ref("D"), 3000),
  ]);
  files = ["Notes.md", `${folder}/canvas.dohc.json`, `${folder}/Plan.md`, `${folder}/chart.html`];
  fake("appView").mockResolvedValue({ kind: "received", publicationId: null });
  fake("readWorkspaceText").mockImplementation(async (input: { relativePath: string }) => {
    expect(input).toEqual({ workspaceId: ID, relativePath: `${folder}/canvas.dohc.json` });
    return canvasText(layout);
  });
  fake("describeWorkReferences").mockImplementation(
    async (input: { workspaceId: string; references: string[] }) => {
      expect(input.workspaceId).toBe(ID);
      const open: Record<string, unknown> = {
        [ref("P")]: { to: "file", path: `${folder}/Plan.md` },
        [ref("H")]: { to: "file", path: `${folder}/chart.html` },
        [ref("A")]: { to: "app", path: `${folder}/shop` },
        // A list the owner granted. A list without a grant resolves to nothing.
        [ref("D")]: { to: "data", datasetId: "stock", tableId: "items" },
      };
      return {
        links: input.references.map((reference) => ({ reference, open: open[reference] ?? null })),
      };
    },
  );
  render(show(withShare({ access: "edit" })));

  const canvas = await screen.findByRole("region", { name: "Print fair" });
  expect(screen.getByRole("tab", { name: "Canvas" }).getAttribute("aria-selected")).toBe("true");
  const widget = (name: string) => within(canvas).getByRole("article", { name });
  const page = await within(canvas).findByRole("article", { name: "Plan" });
  const pageInspector = within(page).getByTestId("inspector");
  expect(pageInspector.dataset.path).toBe(`${folder}/Plan.md`);
  expect(pageInspector.dataset.editable).toBe("true");
  expect(pageInspector.dataset.canSwitchAccount).toBe("true");
  // A received HTML file is never trusted to run on its own.
  expect(within(widget("chart.html")).getByTestId("inspector").dataset.received).toBe("true");
  // No Room is confirmed for this person, so none shows.
  expect(widget("Room").textContent).toContain("This Room isn't open to you now.");
  await waitFor(() =>
    expect(widget("shop").textContent).toContain("isn’t available in this share"),
  );
  expect(called("appView").every(([request]) => request.action === "inspectReceived")).toBe(true);
  expect(widget("Not shared").textContent).toContain("isn't part of this share");
  // The granted list shows through the share by its id, and the Edit share may change it.
  const list = within(canvas).getByTestId("shared-list");
  expect(list.dataset).toMatchObject({ dataset: "stock", table: "items", writable: "true" });
  // Its changes go to the share once the view is open.
  expect(collectionChangesAdmitted(ID)).toBe(true);
  expect(widget("example.com").textContent).toContain(url);
  // With Edit, only what opens here moves, and only by asking the server.
  const articles = within(canvas).getAllByRole("article");
  const movable = articles.filter((article) => article.querySelector(".cv-edge"));
  expect(movable).toEqual([page, widget("chart.html"), list.closest("article")]);
  fake("moveSharedWidgets").mockImplementation(
    async ({ moves }: { moves: { id: string; to: { x: number } }[] }) => {
      for (const { id, to } of moves)
        Object.assign(layout.cards.find((each) => each.id === id)!.bounds, to);
      return { moved: true };
    },
  );
  const planCard = layout.cards[1]!;
  const from = { ...planCard.bounds };
  fireEvent.keyDown(within(page).getByRole("group", { name: "Plan" }), { key: "ArrowRight" });
  expect(page.style.transform).toBe("translate(508px, 0px)");
  await waitFor(() =>
    expect(called("moveSharedWidgets")).toEqual([
      [{ workspaceId: ID, canvasId, moves: [{ id: planCard.id, from, to: { ...from, x: 508 } }] }],
    ]),
  );
  fireEvent.keyDown(within(widget("Room")).getByRole("group", { name: "Room" }), {
    key: "ArrowRight",
  });
  expect(widget("Room").style.transform).toBe("translate(0px, 0px)");
  for (const name of [
    "browserView",
    "publishOwnerApp",
    "getSitePackage",
    "listSites",
    "listChatChannels",
    "makeWorkReference",
    "writeWorkspaceText",
    "createWorkspaceFile",
    "createWorkspaceFolder",
    "createChatChannel",
  ])
    expect(called(name)).toEqual([]);
  expect(called("openWorkspace")).toEqual([[{ workspaceId: ID }]]);
  expect(called("sharedRoom")[0]).toEqual([{ workspaceId: ID }]);

  // History stays in the share. One visible change can be reviewed before asking.
  fake("listHistory").mockResolvedValue({
    status: "ready",
    workspaceId: ID,
    entries: [
      {
        kind: "file",
        moment: {
          path: folder + "/Plan.md",
          id: "revision",
          versionId: "main",
          operation: "write",
          recordedAtMs: 1,
        },
      },
    ],
  });
  fake("preparePrivateAsk").mockResolvedValue({
    preview: "Plan.md saved",
    evidence: "> Plan",
    revision: "v1",
    agents: [],
  });
  fireEvent.click(within(canvas).getByRole("button", { name: "History" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ask my agent about Plan.md" }));
  await screen.findByText("Plan.md saved");
  expect(called("preparePrivateAsk")).toEqual([
    [
      {
        workspaceId: ID,
        canvasFolder: folder,
        origin: { kind: "history", momentIds: ["revision"] },
      },
    ],
  ]);
  expect(screen.queryByText("All changes")).toBeNull();
  expect(called("askPrivately")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Close private question" }));
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "History" })).getByRole("button", { name: "Close" }),
  );

  // The owner removes a widget this person has expanded: the rest of the canvas comes back.
  const grip = within(page).getByRole("group", { name: "Plan" });
  fireEvent.pointerDown(grip, { pointerId: 3, button: 0, clientX: 10, clientY: 10 });
  fireEvent.doubleClick(grip);
  await waitFor(() => expect(widget("chart.html").hasAttribute("inert")).toBe(true));
  // A Refresh brings the owner's change and reaches the canvas's files as it does in Files.
  const share = () => within(widget("chart.html")).getByTestId("inspector").dataset.share;
  expect(share()).toBe("0");
  layout.cards = layout.cards.filter((each) => each.reference !== ref("P"));
  refreshResult = (payload) => ({ ...UNCHANGED(payload), status: "updated", changedPaths: 1 });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(within(canvas).queryByRole("article", { name: "Plan" })).toBeNull());
  expect(widget("chart.html").hasAttribute("inert")).toBe(false);
  await waitFor(() => expect(share()).toBe("1"));

  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  // Moves go through the server, so the layout file itself stays read-only at Edit.
  fireEvent.click(await screen.findByRole("button", { name: `${folder}/canvas.dohc.json` }));
  await waitFor(() => expect(inspector().dataset.path).toBe(`${folder}/canvas.dohc.json`));
  expect(inspector().dataset.editable).toBe("false");
  fireEvent.click(await screen.findByRole("button", { name: `${folder}/Plan.md` }));
  expect(inspector().dataset.path).toBe(`${folder}/Plan.md`);
  expect(inspector().dataset.editable).toBe("true");
});

it("opens only the selected shared build, and closes it when the grant disappears", async () => {
  const id = crypto.randomUUID();
  const placementId = crypto.randomUUID();
  const reference = "A".repeat(43);
  const publicationId = "b".repeat(64);
  files = [`canvas-${id}/canvas.dohc.json`];
  fake("readWorkspaceText").mockResolvedValue(
    canvasText(
      canvasLayout(id, [
        { id: placementId, reference, z: 1, bounds: { x: 0, y: 0, width: 400, height: 300 } },
      ]),
    ),
  );
  fake("describeWorkReferences").mockResolvedValue({
    links: [{ reference, open: null, kind: null }],
  });
  let included = true;
  fake("appView").mockImplementation(
    async ({ action, viewId }: { action: string; viewId: string }) => {
      if (action === "inspectReceived")
        return { kind: "received", publicationId: included ? publicationId : null };
      if (action === "close") return { kind: "closed", viewId };
      return {
        kind: "opened",
        viewId,
        publicationId,
        partition: "isolated",
        url: "http://127.0.0.1:4000/bootstrap",
      };
    },
  );
  render(show(withShare({ access: "view" })));
  const card = await screen.findByRole("article", { name: "Shared app" });
  expect(card.querySelector("webview")).toBeNull();
  expect(screen.queryByRole("button", { name: "Play canvas" })).toBeNull();
  fireEvent.click(within(card).getByRole("button", { name: "Open app" }));
  await waitFor(() =>
    expect(card.querySelector("webview")?.getAttribute("partition")).toBe("isolated"),
  );
  const open = called("appView").find(([input]) => input.action === "openReceived")![0];
  expect(open).toEqual({
    action: "openReceived",
    workspaceId: ID,
    viewId: expect.any(String),
    reference,
    canvasPlacementId: placementId,
    publicationId,
    colorScheme: "light",
  });
  included = false;
  act(() => {
    for (const [listener] of called("onAppViewEvent"))
      listener({ kind: "approval-ended", viewId: open.viewId });
  });
  await screen.findByRole("article", { name: "Not shared" });
  expect(document.querySelector("webview")).toBeNull();
  expect(fake("appView")).toHaveBeenCalledWith({
    action: "close",
    workspaceId: ID,
    viewId: open.viewId,
  });
  expect(called("publishOwnerApp")).toEqual([]);
});

it("says a shared app stopped working in place of its blank frame, and opens it again", async () => {
  const id = crypto.randomUUID();
  const reference = "A".repeat(43);
  const publicationId = "b".repeat(64);
  files = [`canvas-${id}/canvas.dohc.json`];
  fake("readWorkspaceText").mockResolvedValue(
    canvasText(
      canvasLayout(id, [
        {
          id: crypto.randomUUID(),
          reference,
          z: 1,
          bounds: { x: 0, y: 0, width: 400, height: 300 },
        },
      ]),
    ),
  );
  fake("describeWorkReferences").mockResolvedValue({
    links: [{ reference, open: null, kind: null }],
  });
  fake("appView").mockImplementation(
    async ({ action, viewId }: { action: string; viewId: string }) => {
      if (action === "inspectReceived") return { kind: "received", publicationId };
      if (action === "close") return { kind: "closed", viewId };
      return {
        kind: "opened",
        viewId,
        publicationId,
        partition: "isolated",
        url: "http://127.0.0.1:4000/bootstrap",
      };
    },
  );
  const message = "This app stopped working. Tell the person who shared it with you.";
  const opens = () => called("appView").filter(([input]) => input.action === "openReceived");
  const crash = (viewId: string) =>
    act(() => {
      for (const [listener] of called("onAppViewEvent"))
        listener({ kind: "app-crashed", viewId, message });
    });
  render(show(withShare({ access: "view" })));
  const card = await screen.findByRole("article", { name: "Shared app" });
  fireEvent.click(within(card).getByRole("button", { name: "Open app" }));
  await waitFor(() => expect(card.querySelector("webview")).not.toBeNull());
  crash("another-view");
  expect(card.querySelector("webview")).not.toBeNull();
  crash(opens()[0]![0].viewId);
  await within(card).findByText(message);
  expect(card.querySelector("webview")).toBeNull();
  fireEvent.click(within(card).getByRole("button", { name: "Open app" }));
  await waitFor(() => expect(card.querySelector("webview")).not.toBeNull());
  expect(within(card).queryByText(message)).toBeNull();
  expect(opens()).toHaveLength(2);
});

// A received canvas with a Room card, and this device's copy of its Room.
function receivedRoomCanvas(access: "view" | "comment" | "edit", renderView = show) {
  const canvasId = crypto.randomUUID();
  const folder = `canvas-${canvasId}`;
  const layout = canvasLayout(canvasId, [
    {
      id: crypto.randomUUID(),
      reference: "room",
      z: 1,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
    },
  ]);
  files = [`${folder}/canvas.dohc.json`];
  fake("readWorkspaceText").mockResolvedValue(canvasText(layout));
  const chat = inMemoryChat(ID);
  chat.addChannel("room-wire", { name: "Print fair room" });
  chat.addThread("earlier", "room-wire");
  chat.post("earlier", "m1", "Stock is low on prints");
  for (const [name, method] of Object.entries({ ...bridgeMock, ...chat.port }))
    if (typeof method === "function" && !(name in known))
      fake(name).mockImplementation(method as never);
  // As the desktop holds every view.
  const held = (share: Parameters<typeof withShare>[0]) => (
    <ReactionStoreProvider workspaceId={ID}>
      <PendingSendsProvider workspaceId={ID}>{renderView(withShare(share))}</PendingSendsProvider>
    </ReactionStoreProvider>
  );
  const view = render(held({ access }));
  return { chat, rerender: (share: Parameters<typeof withShare>[0]) => view.rerender(held(share)) };
}
const linkedRoom = {
  roomShareId: "room-share",
  channelWireId: "room-wire",
  recipientUserId: "ben",
  access: "read-only" as const,
};
const roomWidget = async () =>
  within(await screen.findByRole("region", { name: "Print fair" })).getByRole("article", {
    name: "Room",
  });
const UNCHECKED = "dohc can't reach the server to check this Room. Try again when you're online.";

it("shows a received canvas's Room from this device's copy, read-only at View", async () => {
  fake("sharedRoom").mockResolvedValue({ room: linkedRoom });
  const { chat } = receivedRoomCanvas("view");
  const widget = await roomWidget();
  // The Room's history comes from this view's own pulled copy.
  await waitFor(() =>
    expect(called("listChatMessages")).toContainEqual([{ workspaceId: ID, threadId: "earlier" }]),
  );
  expect(within(widget).getByTestId("chats-lane-read-only").textContent).toContain(
    "Posting needs Comment or Edit",
  );
  expect(within(widget).queryByTestId("chats-lane-composer")).toBeNull();
  expect(called("sharedRoom")[0]).toEqual([{ workspaceId: ID }]);
  // Only the view's own copy is read; nothing reaches the owner's home.
  for (const [input] of called("listChatChannels") as [{ workspaceId: string }][])
    expect(input).toMatchObject({ workspaceId: ID, localOnly: true });
  expect(chat.calls("sendChatMessage")).toEqual([]);

  // The Room's grant ends: the panel goes.
  fake("sharedRoom").mockResolvedValue({ room: null });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(widget.textContent).toContain("This Room isn't open to you now."));
});

async function openPrivateQuestion(renderView = show) {
  fake("sharedRoom").mockResolvedValue({ room: { ...linkedRoom, access: "read-write" } });
  const { chat, rerender } = receivedRoomCanvas("edit", renderView);
  const plan = {
    preview: "Stock is low on prints",
    evidence: "> Stock is low on prints",
    revision: "original",
    draftKey: "question",
    work: [{ kind: "page", name: "Plan.md", canEdit: true }],
    canEdit: true,
    writableRoomShareId: linkedRoom.roomShareId,
    agents: [{ id: "nova", name: "Nova" }],
  };
  const prepare = fake("preparePrivateAsk").mockResolvedValue(plan);
  const open = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Ask my agent" }));
    return screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Question" });
  };
  const question = await open();
  fireEvent.change(question, { target: { value: "Check the draft." } });
  const allow = () => screen.queryByRole<HTMLInputElement>("checkbox", { name: /Allow edits/ });
  fireEvent.click(allow()!);
  const refresh = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
  const ask = () => screen.getByRole<HTMLButtonElement>("button", { name: "Ask Nova" });
  return { prepare, plan, question, allow, open, rerender, refresh, ask, chat };
}

it("keeps the private question but drops edit consent when the received canvas changes level", async () => {
  // DesktopRoot publishes the new workspace from the registry callback as it resolves.
  let registry: PromiseWithResolvers<WorkspaceSummary>;
  let refreshingAtPublication: boolean | undefined;
  function Registry({ initial }: { initial: WorkspaceSummary }) {
    const [workspace, publish] = useState(initial);
    useLayoutEffect(() => {
      if (workspace !== initial)
        refreshingAtPublication = screen.getByRole<HTMLButtonElement>("button", {
          name: "Refresh",
        }).disabled;
    }, [workspace, initial]);
    return cloneElement(show(workspace), {
      refreshWorkspaceRegistry: async () => {
        const next = await registry.promise;
        publish(next);
        return [next];
      },
    });
  }
  const { prepare, plan, question, allow, open, refresh, ask, chat } = await openPrivateQuestion(
    (initial) => <Registry initial={initial} />,
  );
  const refreshAt = async (access: "comment" | "edit", start = refresh) => {
    registry = Promise.withResolvers<WorkspaceSummary>();
    refreshingAtPublication = undefined;
    prepare.mockClear();
    await start();
    expect(ask().disabled).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
    await act(async () => {
      registry.resolve(withShare({ access }));
      // Let the registry and the waiting Refresh finish in the same turn.
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    expect(refreshingAtPublication).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(1);
  };
  await refreshAt("edit");
  expect(allow()?.checked).toBe(true);
  // Both levels can post to the very same Room.
  const comment = {
    ...plan,
    revision: "comment",
    canEdit: false,
    work: [{ kind: "page", name: "Plan.md", canEdit: false }],
  };
  prepare.mockResolvedValue(comment);
  await refreshAt("comment");
  expect(allow()).toBeNull();
  expect(screen.getByText("Page · Plan.md").parentElement?.textContent).toContain("Read only");
  expect(screen.getByDisplayValue("Check the draft.")).toBe(question);

  prepare.mockResolvedValue(plan);
  await refreshAt("edit");
  expect(allow()?.checked).toBe(false);
  fireEvent.click(allow()!);

  // A background check can also start a foreground refresh to confirm an upgrade.
  prepare.mockResolvedValue(comment);
  await refreshAt("comment");
  fake("refreshSharedView").mockResolvedValueOnce({
    ...UNCHANGED({ workspaceId: ID }),
    probed: true,
    levelChanged: true,
  });
  fake("checkSharedViewAccess").mockResolvedValueOnce({
    status: "current",
    access: "comment",
    relayStatesMore: true,
  });
  prepare.mockResolvedValue(plan);
  await refreshAt("edit", () =>
    act(async () => {
      chat.emit({ workspaceId: ID, pullShare: true });
    }),
  );
  expect(
    called("refreshSharedView")
      .slice(-2)
      .map(([input]) => input.trigger),
  ).toEqual(["background", "manual"]);
  expect(allow()?.checked).toBe(false);
  expect(screen.getByDisplayValue("Check the draft.")).toBe(question);
  fireEvent.click(allow()!);
  fireEvent.click(screen.getByRole("button", { name: "Close private question" }));
  expect((await open()).value).toBe("Check the draft.");
  expect(allow()?.checked).toBe(false);
});

it("keeps the edit choice on a running private question until it stops", async () => {
  const { ask, allow, rerender, prepare } = await openPrivateQuestion();
  const answer = Promise.withResolvers<{ answer: string }>();
  fake("askPrivately").mockReturnValueOnce(answer.promise);
  fake("stopPrivateAsk").mockResolvedValueOnce(undefined);
  fireEvent.click(ask());
  expect(called("askPrivately")[0]?.[0]).toMatchObject({ allowEdits: true });
  prepare.mockClear();
  await act(async () => rerender({ access: "comment" }));
  await act(async () => rerender({ access: "edit" }));
  expect(prepare).not.toHaveBeenCalled();
  expect(allow()?.disabled).toBe(true);
  expect(allow()?.checked).toBe(true);
  expect(screen.getByText("Page · Plan.md").parentElement?.textContent).toContain("Can edit");

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  });
  await act(async () => answer.resolve({ answer: "Stopped." }));
  expect(allow()?.disabled).toBe(false);
  expect(allow()?.checked).toBe(false);
  expect(screen.getByText("Page · Plan.md").parentElement?.textContent).toContain("Read only");
});

it("drops private edit consent if Edit is lost and restored during one Refresh", async () => {
  const { prepare, plan, question, allow, refresh, ask, rerender } = await openPrivateQuestion();
  const pull = Promise.withResolvers<RefreshSharedViewResult>();
  fake("refreshSharedView").mockReturnValueOnce(pull.promise);
  const checked = Promise.withResolvers<typeof plan>();
  prepare.mockClear().mockReturnValueOnce(checked.promise);
  expect(allow()?.checked).toBe(true);
  await refresh();
  question.focus();
  question.setSelectionRange(5, 5);
  const banner = screen.getByTestId("shared-view-banner");
  // An independent check lowers access. The registry restores Edit before the pull returns.
  fake("checkSharedViewAccess").mockResolvedValueOnce({ status: "current", access: "comment" });
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(banner.dataset.access).toBe("comment");
  expect(allow()).toBeNull();
  await act(async () => rerender({ access: "edit" }));
  expect(banner.dataset.access).toBe("edit");
  expect(ask().disabled).toBe(true);
  expect(allow()).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
  await act(async () => pull.resolve(UNCHANGED({ workspaceId: ID })));
  expect(allow()).toBeNull();
  await act(async () => checked.resolve(plan));
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(screen.getByDisplayValue("Check the draft.")).toBe(question);
  expect(document.activeElement).toBe(question);
  expect(question.selectionStart).toBe(5);
  expect(allow()?.checked).toBe(false);
  fake("askPrivately").mockResolvedValueOnce({ answer: "Ready." });
  await act(async () => {
    fireEvent.click(ask());
  });
  expect(called("askPrivately")[0]?.[0]).toMatchObject({
    revision: plan.revision,
    allowEdits: false,
  });
});

it("keeps typing in a private question when an access check fails and hides unverified work", async () => {
  const { prepare, plan, question, allow, rerender, refresh } = await openPrivateQuestion();
  const panel = within(screen.getByRole("region", { name: "Ask my agent" }));
  // An earlier Refresh must not suppress a later background level change.
  await refresh();
  question.focus();
  question.setSelectionRange(5, 5);
  prepare.mockClear().mockRejectedValueOnce(new Error("Check your access."));
  await act(async () => rerender({ access: "comment" }));
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(panel.getByRole("alert").textContent).toContain("Check your access.");
  expect(document.activeElement).toBe(question);
  expect(question.selectionStart).toBe(5);
  expect(panel.queryByText(plan.preview)).toBeNull();
  expect(panel.queryByText("Page · Plan.md")).toBeNull();
  expect(allow()).toBeNull();
  expect(panel.queryByRole("button", { name: "Ask Nova" })).toBeNull();
  fireEvent.change(question, { target: { value: "Check again." } });
  prepare.mockResolvedValue({ ...plan, revision: "comment", work: [], canEdit: false });
  await refresh();
  expect(panel.getByDisplayValue("Check again.")).toBe(question);
  expect(panel.getByText(plan.preview)).toBeTruthy();
  expect(allow()).toBeNull();
});

it("checks the private question once after a changed Refresh and paces background edits", async () => {
  const { prepare, plan, allow, refresh, ask, chat } = await openPrivateQuestion();
  refreshResult = (payload) => ({ ...UNCHANGED(payload), status: "updated", changedPaths: 1 });
  const listing = Promise.withResolvers<void>();
  fake("listWorkspaceFiles").mockImplementationOnce(async () => {
    await listing.promise;
    return known.listWorkspaceFiles();
  });
  const checked = Promise.withResolvers<typeof plan>();
  prepare.mockClear().mockReturnValue(checked.promise);
  await refresh();
  // The Collections were listed. The file list and registry are still outstanding.
  expect.soft(prepare).not.toHaveBeenCalled();
  await act(async () => listing.resolve());
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(ask().disabled).toBe(true);
  await act(async () => checked.resolve(plan));
  expect(allow()?.checked).toBe(true);
  // A second file change repaints the canvas and waits for the next paced check.
  await act(async () => chat.emit({ workspaceId: ID, pullShare: true }));
  expect(called("listWorkspaceFiles")).toHaveLength(3);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it("refreshes an open private question at the same level and ignores a late selection", async () => {
  const { prepare, plan, question, allow, refresh, ask } = await openPrivateQuestion();
  const pull = Promise.withResolvers<RefreshSharedViewResult>();
  fake("refreshSharedView").mockReturnValueOnce(pull.promise);
  const late = Promise.withResolvers<typeof plan>();
  prepare.mockReturnValueOnce(late.promise);
  await refresh();
  expect(ask().disabled).toBe(true);
  fireEvent.click(ask());
  expect(called("askPrivately")).toEqual([]);
  fireEvent.change(question, { target: { value: "Check before printing." } });
  await act(async () => pull.resolve(UNCHANGED({ workspaceId: ID })));
  expect(ask().disabled).toBe(true);

  prepare.mockResolvedValue({
    ...plan,
    revision: "moved",
    work: [{ kind: "page", name: "Packing.md", canEdit: true }],
  });
  await refresh();
  await act(async () => late.resolve(plan));
  expect(screen.getByText("Page · Packing.md")).toBeTruthy();
  expect(screen.queryByText("Page · Plan.md")).toBeNull();
  expect(allow()?.checked).toBe(false);
  const answer = Promise.withResolvers<{ answer: string }>();
  fake("askPrivately").mockReturnValue(answer.promise);
  fireEvent.click(ask());
  expect(called("askPrivately")[0]?.[0]).toMatchObject({
    question: "Check before printing.",
    revision: "moved",
    allowEdits: false,
  });
  // A later Refresh must leave the sent question and answer together.
  prepare.mockClear();
  await refresh();
  expect(screen.getByText("Stop")).toBeTruthy();
  await act(async () => answer.resolve({ answer: "Ready." }));
  await refresh();
  expect(screen.getByText("Check before printing.")).toBeTruthy();
  expect(screen.getByText("Ready.")).toBeTruthy();
  expect(prepare).not.toHaveBeenCalled();
});

it("stops posting in a received Room when a refresh can't check it, and says why", async () => {
  fake("sharedRoom").mockResolvedValue({ room: { ...linkedRoom, access: "read-write" } });
  receivedRoomCanvas("comment");
  const widget = await roomWidget();
  await within(widget).findByTestId("chats-lane-composer");

  fake("sharedRoom").mockRejectedValue(new Error(UNCHECKED));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(within(widget).queryByTestId("chats-lane-composer")).toBeNull());
  // The Room stays to read, with why it can't take a post where the composer was.
  expect(
    within(within(widget).getByTestId("chats-lane-read-only")).getByTestId("shared-room-unchecked")
      .textContent,
  ).toContain("dohc can't reach the server to check this Room.");

  fake("sharedRoom").mockResolvedValue({ room: { ...linkedRoom, access: "read-write" } });
  fireEvent.click(within(widget).getByRole("button", { name: "Try again" }));
  await within(widget).findByTestId("chats-lane-composer");
  expect(within(widget).queryByTestId("shared-room-unchecked")).toBeNull();
});

it("checks the Room again after a Refresh that failed, and posts nothing while it can't", async () => {
  fake("sharedRoom").mockResolvedValue({ room: { ...linkedRoom, access: "read-write" } });
  receivedRoomCanvas("comment");
  const widget = await roomWidget();
  await within(widget).findByTestId("chats-lane-composer");

  fake("refreshSharedView").mockRejectedValue(new Error("offline"));
  fake("sharedRoom").mockRejectedValue(new Error(UNCHECKED));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(within(widget).queryByTestId("chats-lane-composer")).toBeNull());
  expect(within(widget).getByTestId("shared-room-unchecked").textContent).toContain(
    "dohc can't reach the server to check this Room.",
  );
});

it("takes no post while the Room is checked again after a check failed", async () => {
  fake("sharedRoom").mockResolvedValue({ room: { ...linkedRoom, access: "read-write" } });
  receivedRoomCanvas("comment");
  const widget = await roomWidget();
  await within(widget).findByTestId("chats-lane-composer");
  fake("sharedRoom").mockRejectedValue(new Error(UNCHECKED));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await within(widget).findByTestId("shared-room-unchecked");

  let answer!: (result: { room: Omit<typeof linkedRoom, "access"> & { access: string } }) => void;
  fake("sharedRoom").mockImplementation(() => new Promise((done) => (answer = done)));
  const asked = called("sharedRoom").length;
  fireEvent.click(within(widget).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(called("sharedRoom").length).toBe(asked + 1));
  await act(async () => undefined);
  expect(within(widget).queryByTestId("chats-lane-composer")).toBeNull();
  answer({ room: { ...linkedRoom, access: "read-write" } });
  await within(widget).findByTestId("chats-lane-composer");
});

it("closes the Room once access to the canvas ends, whatever the last check said", async () => {
  fake("sharedRoom").mockResolvedValue({ room: { ...linkedRoom, access: "read-write" } });
  const { rerender } = receivedRoomCanvas("comment");
  const widget = await roomWidget();
  await within(widget).findByTestId("chats-lane-composer");
  const asked = called("sharedRoom").length;
  rerender({ access: "comment", ended: true });
  await waitFor(() => expect(within(widget).queryByTestId("chats-lane-composer")).toBeNull());
  expect(widget.querySelector("[data-shared-room]")).toBeNull();
  // An ended canvas asks the server nothing about its Room.
  await act(async () => undefined);
  expect(called("sharedRoom")).toHaveLength(asked);
});

it("shows no Room while the server can't be reached to check it, and checks again on Try again", async () => {
  fake("sharedRoom").mockRejectedValue(new Error(UNCHECKED));
  receivedRoomCanvas("comment");
  const widget = await roomWidget();
  await waitFor(() =>
    expect(within(widget).getByTestId("shared-room-unchecked").textContent).toContain(
      "dohc can't reach the server to check this Room.",
    ),
  );
  expect(called("listChatChannels")).toEqual([]);
  expect(called("listChatMessages")).toEqual([]);

  fake("sharedRoom").mockResolvedValue({ room: linkedRoom });
  fireEvent.click(within(widget).getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(called("listChatMessages")).toContainEqual([{ workspaceId: ID, threadId: "earlier" }]),
  );
  expect(within(widget).queryByTestId("shared-room-unchecked")).toBeNull();
});

/** An open page of the list "stock" takes changes, and `sent` holds each request until the test answers it. */
function listChanges() {
  const sent: Array<(answer: { result: { id: number; version: number } }) => void> = [];
  const edit = { operationId: "edit", kind: "edit", readOnly: false, fieldIds: ["name"] };
  const queue = writeQueueFor(`${ID}/stock/items`),
    page = queue.page();
  page.sync({
    workspaceId: ID,
    datasetId: "stock",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tableName: "Items",
    fields: [{ fieldId: "name", name: "Name", type: "text", required: false, unique: false }],
    operations: [{ ...edit, name: "edit", label: "edit", access: "owner", tableId: "items" }],
    offline: false,
    invoke: vi.fn(() => new Promise((resolve) => sent.push(resolve))),
    onError: vi.fn(),
    onSettled: vi.fn(),
    confirmed: vi.fn(),
    dropped: vi.fn(() => false),
    unconfirmed: vi.fn(),
    read: vi.fn(),
    describe: vi.fn(),
  } as WriteQueueHost);
  const closePage = page.open();
  onTestFinished(() => {
    closePage();
    resetWriteQueuesForTests();
  });
  const change = (id: number, value: string) => ({
    kind: "edit" as const,
    record: { id, version: 1 },
    operationId: "edit",
    values: {
      name: {
        value,
        under: {
          fieldId: "name",
          name: "Name",
          type: "text" as const,
          required: false,
          unique: false,
        },
      },
    },
    label: "Saved the edit",
  });
  return { queue, sent, change };
}

it("sends a shared list's changes from Files only while the share allows Edit", async () => {
  files = ["stock/dataset.json", "Notes.md"];
  showDataset("stock", "stock/dataset.json", "items", "Items");
  const view = render(show(withShare({ access: "edit" })));
  fireEvent.click(await screen.findByRole("button", { name: "stock/dataset.json" }));
  await screen.findByTestId("collection");
  const { queue, sent, change } = listChanges();
  queue.enqueue(change(1, "Lanterns"));
  const waiting = queue.enqueue(change(2, "Kites"));
  expect(sent).toHaveLength(1);

  view.rerender(show(withShare({ access: "view" })));
  await waitFor(() => expect(collectionChangesAdmitted(ID)).toBe(false));
  act(() => sent[0]!({ result: { id: 1, version: 2 } }));
  await waitFor(() => expect(queue.size).toBe(1));
  expect(sent).toHaveLength(1);
  expect(queue.find(waiting)?.state).toBe("queued");

  // At Edit again, the waiting one goes by itself.
  view.rerender(show(withShare({ access: "edit" })));
  await waitFor(() => expect(sent).toHaveLength(2));

  view.rerender(show(withShare({ access: "edit", ended: true })));
  await waitFor(() => expect(collectionChangesAdmitted(ID)).toBe(false));
  view.unmount();
  expect(collectionChangeShell(ID)).toBeUndefined();
});

it("sends a granted list's changes from a received canvas only while the share allows Edit", async () => {
  const canvasId = crypto.randomUUID();
  const folder = `canvas-${canvasId}`;
  const layout = canvasLayout(canvasId, [
    {
      id: crypto.randomUUID(),
      reference: "D".repeat(43),
      z: 1,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
    },
  ]);
  files = [`${folder}/canvas.dohc.json`];
  fake("readWorkspaceText").mockResolvedValue(canvasText(layout));
  fake("describeWorkReferences").mockImplementation(async (input: { references: string[] }) => ({
    links: input.references.map((reference) => ({
      reference,
      open: { to: "data", datasetId: "stock", tableId: "items" },
    })),
  }));
  const view = render(show(withShare({ access: "edit" })));
  const list = await screen.findByTestId("shared-list");
  expect(list.dataset.writable).toBe("true");
  expect(collectionChangesAdmitted(ID)).toBe(true);
  // A Refresh that pulls nothing still reads the list again: the owner may have removed its grant.
  const before = Number(list.dataset.revision);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(Number(screen.getByTestId("shared-list").dataset.revision)).toBeGreaterThan(before),
  );

  // Two changes made at Edit: the first is on its way, the second waits behind it.
  const { queue, sent, change } = listChanges();
  queue.enqueue(change(1, "Lanterns"));
  const waiting = queue.enqueue(change(2, "Kites"));
  expect(sent).toHaveLength(1);

  // Files shows the same share, so what waits still goes from there.
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  expect(collectionChangesAdmitted(ID)).toBe(true);
  fireEvent.click(screen.getByRole("tab", { name: "Canvas" }));
  await screen.findByTestId("shared-list");

  // The share drops to View: the list offers no changes, and the waiting one isn't sent.
  view.rerender(show(withShare({ access: "view" })));
  await waitFor(() => expect(screen.getByTestId("shared-list").dataset.writable).toBe("false"));
  expect(collectionChangesAdmitted(ID)).toBe(false);
  act(() => sent[0]!({ result: { id: 1, version: 2 } }));
  await waitFor(() => expect(queue.size).toBe(1));
  expect(sent).toHaveLength(1);
  expect(queue.find(waiting)?.state).toBe("queued");

  // An Edit share whose access ended sends nothing either.
  view.rerender(show(withShare({ access: "edit", ended: true })));
  await waitFor(() => expect(screen.getByTestId("shared-list").dataset.writable).toBe("false"));
  expect(collectionChangesAdmitted(ID)).toBe(false);
  expect(sent).toHaveLength(1);
});

it("opens on Files for a membership or a share holding several canvases", async () => {
  const canvas = () => `canvas-${crypto.randomUUID()}/canvas.dohc.json`;
  fake("readWorkspaceText").mockRejectedValue(new Error("Not a canvas share."));
  files = ["Notes.md", canvas()];
  const view = render(show(withShare({ access: "edit", membership: true, canSendChanges: true })));
  await screen.findByRole("button", { name: "Notes.md" });
  expect(screen.queryByRole("tab", { name: "Canvas" })).toBeNull();
  view.unmount();

  files = ["Notes.md", canvas(), canvas()];
  fake("readWorkspaceText").mockClear();
  render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  expect(screen.queryByRole("tab", { name: "Canvas" })).toBeNull();
  expect(called("readWorkspaceText")).toEqual([]);
});

it("flushes this share's draft before proposing, leaving drafts in other homes alone", async () => {
  const write = Promise.withResolvers<void>();
  let dirty = true;
  const save = vi.fn(async () => {
    await write.promise;
    dirty = false;
  });
  const elsewhere = vi.fn(async () => undefined);
  const unregister = registerPendingEditorDraft(
    () => dirty,
    save,
    () => {},
    () => ({ workspaceId: ID, path: "Plan.txt" }),
  );
  const forget = registerPendingEditorDraft(
    () => dirty,
    elsewhere,
    () => {},
    () => ({ workspaceId: "elsewhere", path: "Personal.txt" }),
  );
  try {
    fake("submitShareChanges").mockResolvedValue({
      ok: true,
      submitted: 1,
      capturedLocalChanges: 1,
      skippedOutsideShare: 0,
      morePending: false,
    });
    render(show(withShare({ access: "edit" })));
    await screen.findByRole("button", { name: "Notes.md" });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Send changes",
        description: /all pending files.*review/i,
      }),
    );
    expect(save).toHaveBeenCalledOnce();
    expect(called("submitShareChanges")).toHaveLength(0);
    write.resolve();
    await waitFor(() => expect(called("submitShareChanges")).toHaveLength(1));
    expect(elsewhere).not.toHaveBeenCalled();
  } finally {
    dirty = false;
    write.resolve();
    unregister();
    forget();
  }
});

it("checks a lost proposal reply without resending any pending files", async () => {
  fake("submitShareChanges").mockResolvedValue({
    ok: false,
    capturedLocalChanges: 1,
    errorMessage: "Lost connection",
  });
  fake("listMyShareChanges").mockResolvedValue({ proposals: [] });
  render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  const prior = called("checkSharedViewAccess").length;
  fireEvent.click(screen.getByTestId("shared-view-send-changes"));
  await waitFor(() => expect(called("checkSharedViewAccess").length).toBeGreaterThan(prior));
  fake("listMyShareChanges").mockResolvedValue({
    proposals: [{ proposalId: "proposal-1", state: "open", files: 1, createdAtMs: 1700000000000 }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByText(/waiting for review/i);
  expect(called("submitShareChanges")).toHaveLength(1);
});

it("keeps a rejected draft out of a proposal without substituting a recovery copy", async () => {
  let dirty = true;
  const capture = vi.fn();
  const unregister = registerPendingEditorDraft(
    () => dirty,
    async () => {
      throw new Error("disk full");
    },
    capture,
    () => ({ workspaceId: ID, path: "Plan.txt" }),
  );
  try {
    render(show(withShare({ access: "edit" })));
    await screen.findByRole("button", { name: "Notes.md" });
    fireEvent.click(screen.getByTestId("shared-view-send-changes"));
    await waitFor(() =>
      expect(screen.getByTestId("notices").textContent).toContain("Nothing sent"),
    );
    expect(capture).not.toHaveBeenCalled();
    expect(called("submitShareChanges")).toHaveLength(0);
  } finally {
    dirty = false;
    unregister();
  }
});

it("stops before submission if access ends during the save", async () => {
  const write = Promise.withResolvers<void>();
  let dirty = true;
  const unregister = registerPendingEditorDraft(
    () => dirty,
    async () => {
      await write.promise;
      dirty = false;
    },
    () => {},
    () => ({ workspaceId: ID, path: "Plan.txt" }),
  );
  try {
    const view = render(show(withShare({ access: "edit" })));
    await screen.findByRole("button", { name: "Notes.md" });
    fireEvent.click(screen.getByTestId("shared-view-send-changes"));
    view.rerender(show(withShare({ access: "edit", ended: true })));
    await act(async () => write.resolve());
    expect(called("submitShareChanges")).toHaveLength(0);
    expect(screen.queryByTestId("shared-view-send-changes")).toBeNull();
  } finally {
    dirty = false;
    write.resolve();
    unregister();
  }
});

it("keeps a later local save visible when the earlier proposal succeeds", async () => {
  const reply = Promise.withResolvers<unknown>();
  fake("submitShareChanges").mockReturnValue(reply.promise);
  render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  fireEvent.click(screen.getByTestId("shared-view-send-changes"));
  await waitFor(() => expect(called("submitShareChanges")).toHaveLength(1));
  act(() => reportTextSave(ID, "Plan.txt", null, "More"));
  await act(async () =>
    reply.resolve({
      ok: true,
      submitted: 1,
      capturedLocalChanges: 0,
      skippedOutsideShare: 0,
      morePending: false,
    }),
  );
  expect(screen.getByTestId("shared-view-banner").textContent).toContain(
    "File saved on this computer",
  );
});

it("shows the latest review outcome after reopening with reduced access and hides it when revoked", async () => {
  fake("listMyShareChanges").mockResolvedValue({
    proposals: [
      { proposalId: "a", state: "open", files: 1, createdAtMs: 100 },
      { proposalId: "b", state: "declined", files: 1, createdAtMs: 300 },
      { proposalId: "c", state: "accepted", files: 1, createdAtMs: 200 },
    ],
  });
  const view = render(show(withShare({ access: "view" })));
  await screen.findByText(/Latest proposal .*declined.*1 waiting for review/i);
  expect(screen.queryByTestId("shared-view-send-changes")).toBeNull();
  view.rerender(show(withShare({ access: "view", ended: true })));
  expect(screen.queryByText(/Latest proposal/i)).toBeNull();
});

it("does not restore a receipt or an action when a delayed send answers after revocation", async () => {
  const answer = Promise.withResolvers<unknown>();
  fake("submitShareChanges").mockReturnValue(answer.promise);
  fake("listMyShareChanges").mockResolvedValue({ proposals: [] });
  const view = render(show(withShare({ access: "edit" })));
  await screen.findByRole("button", { name: "Notes.md" });
  fireEvent.click(screen.getByTestId("shared-view-send-changes"));
  await waitFor(() => expect(called("submitShareChanges")).toHaveLength(1));
  view.rerender(show(withShare({ access: "edit", ended: true })));
  const reads = called("listMyShareChanges").length;
  await act(async () =>
    answer.resolve({
      ok: true,
      submitted: 1,
      capturedLocalChanges: 0,
      skippedOutsideShare: 0,
      morePending: true,
    }),
  );
  expect(called("listMyShareChanges")).toHaveLength(reads);
  expect(screen.queryByTestId("shared-view-send-changes")).toBeNull();
  expect(screen.queryByTestId("share-changes-skipped")).toBeNull();
  expect(screen.queryByText(/Sent 1 change/)).toBeNull();
});

it("offers an app the person built to the canvas's owner, and takes it back", async () => {
  let state = "open";
  let failing = false;
  fake("publishOwnerApp").mockImplementation(async (request: { action: string }) => {
    if (request.action === "personalFolder")
      return { kind: "personalFolder", path: "C:/apps", apps: [{ appRoot: "trip" }] };
    if (request.action === "checkLocal")
      return { kind: "localChecked", review: "unapproved", approval: null, ended: [] };
    if (failing) throw new Error("offline");
    return {
      kind: "offered",
      proposalId: "proposal-1",
      state,
      folder: "canvas/trip",
      sourcePaths: ["canvas/trip/main.ts"],
    };
  });
  fake("listMyShareChanges").mockResolvedValue({ proposals: [] });
  fake("withdrawShareChanges").mockResolvedValue({ state: "withdrawn" });
  const offers = () =>
    called("publishOwnerApp")
      .map(([request]) => request)
      .filter((request) => request.action === "offer");
  // Only a canvas main says holds the person's own apps shows them, until the share ends.
  const own = { access: "edit", canSendChanges: true, personalApps: true } as const;
  for (const share of [
    { ...own, personalApps: undefined },
    { ...own, ended: true },
  ]) {
    render(show(withShare(share)));
    await screen.findByRole("button", { name: "Notes.md" });
    expect(screen.queryByTestId("shared-view-your-apps")).toBeNull();
    cleanup();
  }
  // Below Edit they stay the person's, with no one to offer them to.
  render(show(withShare({ access: "view", personalApps: true })));
  await screen.findByRole("button", { name: "Notes.md" });
  fireEvent.click(screen.getByTestId("shared-view-your-apps"));
  await screen.findByTestId("your-app-trip");
  expect(screen.queryByRole("button", { name: "Offer to owner" })).toBeNull();
  cleanup();
  fake("publishOwnerApp").mockClear();

  render(show(withShare({ ...own, canOfferApps: true })));
  const button = await screen.findByTestId("shared-view-your-apps");
  const offer = async () => {
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "Offer to owner" }));
  };
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  expect(called("publishOwnerApp")).toEqual([]);
  // A failed try keeps its operation id, so the next one can't become a second offer.
  failing = true;
  await offer();
  await waitFor(() => expect(offers()).toHaveLength(1));
  await waitFor(() => expect(button.textContent).toBe("Your apps"));
  failing = false;
  await offer();
  await waitFor(() => expect(offers()).toHaveLength(2));
  expect(offers()[1]).toEqual(offers()[0]);
  expect(offers()[0]).toMatchObject({ workspaceId: ID, appRoot: "trip" });
  const undo = await screen.findByRole("button", { name: "Undo" });
  expect(screen.getByTestId("notices").textContent).not.toContain("could not offer");
  fireEvent.click(undo);
  await waitFor(() =>
    expect(called("withdrawShareChanges")).toEqual([
      [{ workspaceId: ID, proposalId: "proposal-1" }],
    ]),
  );

  // A retry can find the offer already answered, and then there's nothing to take back.
  state = "accepted";
  await waitFor(() => expect(button.textContent).toBe("Your apps"));
  await offer();
  await waitFor(() =>
    expect(screen.getByTestId("notices").textContent).toContain("accepted trip."),
  );
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("says that a person's own app waits, and opens Your apps, only while they have it", async () => {
  const wait = {
    store: "local",
    noticeId: "app-waits:1",
    kind: "app-waits",
    workspaceId: ID,
    title: "trip waits for you",
    body: "It asks to use Stock.",
    target: { path: "trip" },
    readAtMs: null,
  } as NoticeRow;
  const sentNotices = [wait];
  const shared = (workspace: WorkspaceSummary) => cloneElement(show(workspace), { sentNotices });
  fake("publishOwnerApp").mockImplementation(async (request: { action: string }) =>
    request.action === "personalFolder"
      ? { kind: "personalFolder", path: "C:/apps", apps: [] }
      : { kind: "localChecked", review: "unapproved", approval: null, ended: [] },
  );
  const own = withShare({ access: "view", personalApps: true });
  const view = render(shared(own));
  await waitFor(() =>
    expect(screen.getByTestId("notices").textContent).toContain("It asks to use Stock."),
  );
  fireEvent.click(within(screen.getByTestId("notices")).getByRole("button", { name: "Your apps" }));
  await screen.findByRole("dialog", { name: "Your apps" });
  // The app isn't listed, as when its folder is gone. Main looks, and ends the wait.
  const checks = () =>
    called("publishOwnerApp").filter(([request]) => request.action === "checkLocal");
  await waitFor(() =>
    expect(checks()).toEqual([[{ action: "checkLocal", workspaceId: ID, appRoot: "trip" }]]),
  );
  view.rerender(shared(withShare({ access: "view", personalApps: true, ended: true })));
  await waitFor(() =>
    expect(screen.queryByTestId("notices")?.textContent ?? "").not.toContain("Stock"),
  );
});

describe("moving widgets on a received canvas", () => {
  // The window's session ends when it closes or opens another workspace.
  let sessionEnded = false;
  beforeEach(() => void (sessionEnded = false));
  async function openCanvas() {
    const canvasId = crypto.randomUUID();
    const folder = `canvas-${canvasId}`;
    const cards = ["Plan", "Notes"].map((name, i) => ({
      id: crypto.randomUUID(),
      reference: name[0]!.repeat(43),
      z: 1,
      bounds: { x: i * 500, y: 0, width: 400, height: 300 },
    }));
    const layout = { ...canvasLayout(canvasId, cards, "Fair"), channelName: "Fair", roomId: "r" };
    files = [`${folder}/canvas.dohc.json`, `${folder}/Plan.md`, `${folder}/Notes.md`];
    fake("readWorkspaceText").mockImplementation(async () => canvasText(layout));
    const sources = async ({ references }: { references: string[] }) => ({
      links: references.map((reference) => ({
        reference,
        open: { to: "file", path: `${folder}/${reference[0] === "P" ? "Plan" : "Notes"}.md` },
      })),
    });
    fake("describeWorkReferences").mockImplementation(sources);
    fake("moveSharedWidgets").mockImplementation(
      async ({ moves }: { moves: { id: string; from: { x: number }; to: { x: number } }[] }) => {
        await new Promise((done) => setTimeout(done, 20));
        if (sessionEnded) throw new Error("This shared canvas is no longer open in this window.");
        const [{ id, from, to }] = moves as [(typeof moves)[number]];
        const bounds = cards.find((card) => card.id === id)!.bounds;
        if (bounds.x !== from.x) return { moved: false };
        Object.assign(bounds, to);
        return { moved: true };
      },
    );
    const guarded = (workspace: WorkspaceSummary) => (
      <RecoveryCloseGuard>{show(workspace)}</RecoveryCloseGuard>
    );
    const view = render(guarded(withShare({ access: "edit" })));
    const openAnother = () =>
      view.rerender(guarded({ ...VIEW_SHARE, workspaceId: crypto.randomUUID() }));
    await screen.findByRole("article", { name: "Notes" });
    const widget = (name: string) => screen.getByRole("article", { name });
    const nudge = (name: string) =>
      fireEvent.keyDown(within(widget(name)).getByRole("group", { name }), { key: "ArrowRight" });
    const moves = () =>
      called("moveSharedWidgets").map(([{ moves }]) => [moves[0].from.x, moves[0].to.x]);
    return { cards, sources, widget, nudge, moves, openAnother };
  }

  it("starts from the place on screen while the owner's newer one loads", async () => {
    const h = await openCanvas();
    const loading = Promise.withResolvers<void>();
    fake("describeWorkReferences").mockImplementation(async (input: { references: string[] }) => {
      await loading.promise;
      return h.sources(input);
    });
    const before = called("describeWorkReferences").length;
    h.cards[1]!.bounds.x = 950;
    h.nudge("Plan");
    await waitFor(() => expect(called("describeWorkReferences").length).toBeGreaterThan(before));
    h.nudge("Notes");
    loading.resolve();
    await waitFor(() => expect(h.widget("Notes").style.transform).toBe("translate(950px, 0px)"), {
      timeout: 3_000,
    });
    expect(h.moves()).toEqual([
      [0, 8],
      [500, 508],
    ]);
    expect(h.cards[1]!.bounds.x).toBe(950);
  });

  it("keeps a saved move in place when the canvas can't be read again", async () => {
    const h = await openCanvas();
    fake("describeWorkReferences").mockRejectedValue(new Error("busy"));
    const before = called("describeWorkReferences").length;
    h.nudge("Plan");
    await waitFor(() => expect(called("describeWorkReferences").length).toBeGreaterThan(before));
    await waitFor(() =>
      expect(screen.getByTestId("notices").textContent).toContain(
        "dohc could not show this canvas.",
      ),
    );
    expect(h.widget("Plan").style.transform).toBe("translate(8px, 0px)");
    h.nudge("Plan");
    await waitFor(() => expect(h.moves()).toHaveLength(2), { timeout: 3_000 });
    expect(h.moves()[1]).toEqual([8, 16]);
  });

  it("brings the whole canvas back into view with the owner's own zoom controls", async () => {
    const area = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 800 } as DOMRect);
    onTestFinished(() => area.mockRestore());
    const h = await openCanvas();
    const tools = within(screen.getByRole("navigation", { name: "Canvas tools" }));
    const zoom = () => tools.getByTitle("Reset zoom").textContent;
    const fitted = zoom();
    fireEvent.click(tools.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(tools.getByRole("button", { name: "Zoom in" }));
    await waitFor(() => expect(zoom()).not.toBe(fitted));
    fireEvent.click(tools.getByRole("button", { name: "Fit to canvas" }));
    await waitFor(() => expect(zoom()).toBe(fitted));
    // A widget opened full size covers the canvas these controls move.
    fireEvent.doubleClick(within(h.widget("Plan")).getByRole("group", { name: "Plan" }));
    expect(screen.queryByRole("navigation", { name: "Canvas tools" })).toBeNull();
  });

  it("saves waiting moves when the person leaves the canvas", async () => {
    const h = await openCanvas();
    for (let i = 0; i < 3; i++) h.nudge("Plan");
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(screen.queryByRole("article", { name: "Plan" })).toBeNull();
    await waitFor(() => expect(h.cards[0]!.bounds.x).toBe(24), { timeout: 3_000 });
  });

  it("saves waiting moves before another workspace opens", async () => {
    const h = await openCanvas();
    for (let i = 0; i < 3; i++) h.nudge("Plan");
    fake("openWorkspace").mockImplementation(async () => {
      sessionEnded = true;
      return {};
    });
    h.openAnother();
    await waitFor(() => expect(sessionEnded).toBe(true), { timeout: 3_000 });
    expect(h.cards[0]!.bounds.x).toBe(24);
  });

  it("saves waiting moves before the window closes", async () => {
    const h = await openCanvas();
    const close = vi.spyOn(window, "close").mockImplementation(() => void (sessionEnded = true));
    for (let i = 0; i < 3; i++) h.nudge("Plan");
    const unload = new Event("beforeunload", { cancelable: true });
    act(() => void window.dispatchEvent(unload));
    expect(unload.defaultPrevented).toBe(true);
    await waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(h.cards[0]!.bounds.x).toBe(24);
    const second = new Event("beforeunload", { cancelable: true });
    act(() => void window.dispatchEvent(second));
    expect(second.defaultPrevented).toBe(false);
  });
});

describe("when the shared version replaced an unsent edit", () => {
  const texts: Record<string, string> = { "moment-plan": "My plan", "moment-trip": "My trip" };
  const plan = { path: "docs/Plan.md", momentId: "moment-plan" };
  const trip = { path: "docs/Trip.md", momentId: "moment-trip" };

  // The refresh that runs as the window opens brings the news once.
  function openWith(keptEdits: RefreshSharedViewResult["keptEdits"], failed = false) {
    let told = false;
    refreshResult = (payload) => {
      const result = failed
        ? { ok: false as const, changedPaths: 0, errorMessage: "The server stopped answering." }
        : UNCHANGED(payload);
      if (told || !keptEdits) return result;
      told = true;
      return { ...result, keptEdits };
    };
    fake("readEngineMoment").mockImplementation(async ({ momentId }: { momentId: string }) => ({
      moment: { id: momentId, afterText: texts[momentId] ?? null },
    }));
    render(show(withShare({ access: "edit" })));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  }
  const notices = () => screen.getByTestId("notices").textContent;

  it("says so, and opens the person's whole version to copy", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    openWith([plan]);
    fireEvent.click(await screen.findByRole("button", { name: "Open your version" }));
    expect(notices()).toContain(
      "The shared version of Plan.md replaced yours. Your version is kept in History.",
    );
    expect((await screen.findByTestId("kept-version-text")).textContent).toBe("My plan");
    expect(screen.getByRole("dialog", { name: "Your version" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("kept-version-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("My plan"));
    Reflect.deleteProperty(navigator, "clipboard");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("kept-versions-dialog")).toBeNull();
    // Closing it loses nothing: the notice opens it again.
    fireEvent.click(screen.getByRole("button", { name: "Open your version" }));
    expect(await screen.findByTestId("kept-version-text")).toBeTruthy();
  });

  it("says so even when that refresh failed", async () => {
    openWith([plan], true);
    await waitFor(() => expect(notices()).toContain("Your version is kept in History."));
  });

  it("files one notice for several files, and opens each", async () => {
    openWith([plan, trip]);
    fireEvent.click(await screen.findByRole("button", { name: "Open your versions" }));
    expect(notices()).toContain(
      "The shared versions of 2 files replaced yours. Your versions are kept in History.",
    );
    expect((await screen.findByTestId("kept-version-text")).textContent).toBe("My plan");
    const dialog = screen.getByRole("dialog", { name: "Your versions" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Trip.md in docs" }));
    await waitFor(() =>
      expect(screen.getByTestId("kept-version-text").textContent).toBe("My trip"),
    );
  });

  it("offers nothing to open for a file History can't show", async () => {
    openWith([{ path: "docs/logo.png", momentId: "moment-logo", binary: true }]);
    await waitFor(() =>
      expect(notices()).toContain("The shared version of logo.png replaced yours."),
    );
    expect(screen.queryByRole("button", { name: /Open your version/ })).toBeNull();
  });

  it("tells files of the same name apart by their folder", async () => {
    openWith([plan, { path: "notes/Plan.md", momentId: "moment-trip" }]);
    fireEvent.click(await screen.findByRole("button", { name: "Open your versions" }));
    const dialog = await screen.findByRole("dialog", { name: "Your versions" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Plan.md in notes" }));
    expect(
      await screen.findByRole("region", { name: "Your version of notes/Plan.md" }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("kept-version-text").textContent).toBe("My trip"),
    );
  });

  it("doesn't say a file was replaced when it is gone", async () => {
    openWith([{ path: "docs/logo.png", momentId: "moment-logo", binary: true, removed: true }]);
    await waitFor(() => expect(notices()).toContain("logo.png was moved or removed in the share."));
    expect(notices()).not.toContain("replaced");
    expect(notices()).not.toContain("History");
  });

  it("says what happened when some of several files are gone", async () => {
    openWith([plan, { ...trip, removed: true }]);
    await waitFor(() =>
      expect(notices()).toContain(
        "2 files you changed were replaced, moved or removed in the share. Your versions are kept in History.",
      ),
    );
  });

  it("says when the file is gone from its place", async () => {
    openWith([{ ...plan, removed: true }]);
    await waitFor(() =>
      expect(notices()).toContain(
        "Plan.md was moved or removed in the share. Your version is kept in History.",
      ),
    );
  });
});
