// @vitest-environment jsdom
import { ObserverStub } from "./DesktopWorkspaceShell.testSupport";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "./DesktopWorkspaceShell";
import { chatTabPath } from "./workbench/workbenchState";
import { editorTabTestId } from "../testPins";
import userEvent from "@testing-library/user-event";
import { AUTOSAVE_DEBOUNCE_MS } from "./useAutosavedTextDraft";
import {
  DesktopWorkspaceShell,
  SHARE_VIEW,
  makeShareBridge,
  shellBootstrapProps,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";

const JOINED: Workspace = {
  ...SHARE_VIEW,
  rootPath: "/home/ana/dohc/Community",
  shareView: {
    ...SHARE_VIEW.shareView!,
    access: "comment",
    subjectName: "Community",
    sharerName: "Sam",
    membership: true,
  },
};
const ENDED: Workspace = { ...JOINED, shareView: { ...JOINED.shareView!, ended: true } };

function shell(bridge: ReturnType<typeof makeShareBridge>, workspace: Workspace) {
  return (
    <DesktopWorkspaceShell
      workspace={workspace}
      workspaces={[workspace]}
      {...shellBootstrapProps(bridge)}
      onSwitchWorkspace={() => undefined}
    />
  );
}

describe("a joined workspace", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ObserverStub);
    vi.stubGlobal("IntersectionObserver", ObserverStub);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("looks like an owned workspace, says its level once in the workspace menu, and holds its pull", async () => {
    const bridge = makeShareBridge();
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready" as const, rules: [] },
      files: [{ path: "plan.md", kind: "file" }],
      folders: [],
    });
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, JOINED));
    await waitFor(() =>
      expect(screen.getAllByTestId("tree-row").some((row) => row.dataset.path === "plan.md")).toBe(
        true,
      ),
    );
    await waitFor(() =>
      expect(bridge.refreshSharedView).toHaveBeenCalledWith({
        workspaceId: JOINED.workspaceId,
        trigger: "held",
      }),
    );
    expect(screen.queryByTestId("shared-view-banner")).toBeNull();
    expect(screen.queryByTestId("shared-view-refresh")).toBeNull();
    fireEvent.click(screen.getByTestId("activity-chats"));
    expect(
      within(screen.getByTestId("side-panel")).getByRole("region", { name: "Chats" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("workspace-switcher"));
    const joinedRow = screen
      .getAllByTestId("workspace-switcher-option")
      .find((row) => row.dataset.workspaceId === JOINED.workspaceId)!;
    expect(within(joinedRow).getByTestId("workspace-switcher-level").textContent).toBe(
      "You can comment",
    );
    expect(screen.getAllByText("You can comment")).toHaveLength(1);
  });

  // Controls the level does not allow are absent, not disabled. The level stands in the toggle's place,
  // in the browser's words, with who set it in the tooltip.
  it.each([
    ["view", "View only", "Sam lets members view only"],
    ["comment", "Can comment", "Sam lets members comment"],
  ] as const)(
    "shows a page at %s with its level where the Edit toggle would be, opening or open",
    async (access, label, title) => {
      const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
      vi.stubGlobal("dohcDesktop", bridge);
      render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access } }));
      expect(await screen.findByTestId("document-menu-trigger")).toBeTruthy();
      expect((await screen.findByTestId("level-mark")).textContent).toBe(label);
      await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
      expect(screen.queryByTestId("markdown-edit-toggle")).toBeNull();
      expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
      const mark = screen.getByTestId("level-mark");
      expect(mark.textContent).toBe(label);
      expect(mark.getAttribute("title")).toBe(title);
    },
  );

  // An ended membership edits nothing, so its pages show no Edit, whatever its level was.
  it("shows a page with no Edit toggle once a membership at Edit ended", async () => {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...ENDED, shareView: { ...ENDED.shareView!, access: "edit" } }));
    expect(await screen.findByTestId("document-menu-trigger")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
    expect(screen.queryByTestId("markdown-edit-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByTestId("level-mark").textContent).toBe("Read-only");
  });

  it("keeps the Edit toggle for a member at Edit", async () => {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access: "edit" } }));
    const toggle = await screen.findByTestId("markdown-edit-toggle");
    await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
    expect(toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true").toBe(
      false,
    );
    expect(screen.queryByTestId("level-mark")).toBeNull();
  });

  // F2, Delete and drag follow the rule main's Files menu follows, so none starts a change main refuses.
  it.each([
    ["at View", "view", true, false],
    ["at Comment", "comment", true, false],
    ["at Edit while another account is signed in", "edit", false, false],
    ["at Edit", "edit", true, true],
  ] as const)(
    "offers rename, delete and move in Files only where main takes them, %s",
    async (_state, access, joinedBySignedInAccount, changes) => {
      const bridge = makeShareBridge();
      bridge.listWorkspaceFiles.mockResolvedValue({
        visibility: { status: "ready" as const, rules: [] },
        files: [{ path: "plan.md", kind: "file" }],
        folders: [],
      });
      bridge.cloudStatus.mockResolvedValue({
        connected: true,
        settled: true,
        email: "lee@dohc.test",
        serverUrl: "https://cloud.dohc.test",
        workspaceSynced: true,
        joinedBySignedInAccount,
      });
      vi.stubGlobal("dohcDesktop", bridge);
      render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access } }));
      if (!joinedBySignedInAccount)
        await waitFor(() =>
          expect(screen.getByTestId("sync-status").textContent).toBe("Another account signed in"),
        );
      const row = () =>
        screen
          .getAllByTestId("tree-row")
          .find((candidate) => candidate.dataset.path === "plan.md")!;
      await waitFor(() => expect(row()).toBeTruthy());
      expect(row().getAttribute("draggable")).toBe(String(changes));
      fireEvent.click(row());
      fireEvent.keyDown(row(), { key: "F2" });
      expect(screen.queryByTestId("tree-edit-input") !== null).toBe(changes);
    },
  );

  // The level belongs to the account that joined. While another one is signed in, a page reads
  // Read-only where its Edit toggle would be, and Files offers no New page or New folder.
  it("shows Read-only and offers no New page at Edit while another account is signed in", async () => {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
    bridge.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      email: "lee@dohc.test",
      serverUrl: "https://cloud.dohc.test",
      workspaceSynced: true,
      joinedBySignedInAccount: false,
    });
    vi.stubGlobal("dohcDesktop", bridge);
    render(
      shell(bridge, {
        ...JOINED,
        shareView: { ...JOINED.shareView!, access: "edit", role: "admin" },
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("sync-status").textContent).toBe("Another account signed in"),
    );
    const mark = await screen.findByTestId("level-mark");
    expect(mark.textContent).toBe("Read-only");
    expect(mark.getAttribute("title")).toBe("Signed in as another account");
    expect(screen.queryByTestId("markdown-edit-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: "New page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New folder" })).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh files" })).toBeTruthy();
    expect((await screen.findByTestId("linked-chat-readonly-note")).textContent).toBe(
      "Only the account that joined posts here.",
    );
    expect(screen.queryByTestId("linked-chat-new")).toBeNull();
  });

  // Main refuses a joined workspace's save under another account, so a text,
  // code, JSON or CSV file is read-only too: an edit changes nothing, and
  // neither autosave nor Save sends a write. That holds when the file opens
  // that way and when another account signs in with it open. The second case
  // first edits as the joined account, so the edit path is known to write.
  it.each([
    ["opened while another account is signed in", "notes.txt", false],
    ["open when another account signs in", "notes.txt", true],
    ["opened while another account is signed in", "data.json", false],
    ["open when another account signs in", "data.json", true],
    ["opened while another account is signed in", "table.csv", false],
    ["open when another account signs in", "table.csv", true],
  ] as const)("writes nothing from an editor %s (%s)", async (_state, path, switches) => {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs([path])));
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready" as const, rules: [] },
      files: [{ path, kind: "file" }],
      folders: [],
    });
    const csv = path.endsWith(".csv");
    bridge.readWorkspaceText.mockResolvedValue({
      text: csv ? "a,b\n1,2\n" : "base",
      truncated: false,
      contentHash: "a".repeat(64),
    });
    const status = (joinedBySignedInAccount: boolean) => ({
      connected: true,
      settled: true,
      email: "lee@dohc.test",
      serverUrl: "https://cloud.dohc.test",
      workspaceSynced: true,
      joinedBySignedInAccount,
    });
    bridge.cloudStatus.mockResolvedValue(status(switches));
    const sessionListeners: Array<
      (event: { sessionKey: string | null; phase: "changing" | "ready"; settled: boolean }) => void
    > = [];
    bridge.onCloudSessionChanged.mockImplementation((listener) => {
      sessionListeners.push(listener);
      return () => {};
    });
    vi.stubGlobal("dohcDesktop", bridge);
    const user = userEvent.setup();
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access: "edit" } }));
    const saveState = () =>
      screen.getByTestId(
        csv
          ? "csv-save-state"
          : path.endsWith(".json")
            ? "view-json-save-state"
            : "view-text-save-state",
      );
    const edit = async (typed: string) => {
      if (csv) {
        await user.type(screen.getAllByTestId("csv-cell")[0]!, typed);
      } else {
        const content = (
          await screen.findByTestId(
            path.endsWith(".json") ? "view-json-editor" : "view-text-editor",
          )
        ).querySelector(".cm-content") as HTMLElement;
        await user.click(content);
        await user.keyboard(`{End}${typed}`);
      }
    };
    const shown = async () =>
      csv
        ? (screen.getAllByTestId("csv-cell")[0] as HTMLInputElement).value
        : (
            await screen.findByTestId(
              path.endsWith(".json") ? "view-json-editor" : "view-text-editor",
            )
          ).querySelector(".cm-content")!.textContent;
    await waitFor(() => expect(saveState()).toBeTruthy());
    if (switches) {
      await waitFor(() => expect(saveState().textContent).not.toBe("Read-only"));
      await edit(csv ? "joined" : " joined");
      await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
      bridge.cloudStatus.mockResolvedValue(status(false));
      act(() => {
        for (const listener of sessionListeners)
          listener({ sessionKey: "lee", phase: "ready", settled: true });
      });
    }
    await waitFor(() =>
      expect(screen.getByTestId("sync-status").textContent).toBe("Another account signed in"),
    );
    await waitFor(() => expect(saveState().textContent).toBe("Read-only"));
    const before = await shown();
    const writes = bridge.writeWorkspaceText.mock.calls.length;
    await edit(csv ? "other" : " other");
    await user.keyboard("{Control>}s{/Control}");
    // Past the autosave delay, so a save the edit scheduled would have gone.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_DEBOUNCE_MS + 200));
    });
    expect(await shown()).toBe(before);
    expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(writes);
  });

  it("says in About's Access that another account is signed in, with no Try again", async () => {
    const bridge = makeShareBridge(
      Promise.resolve({ ...storedStateWithTabs(["a.md"]), aboutVisible: true }),
    );
    bridge.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      email: "lee@dohc.test",
      serverUrl: "https://cloud.dohc.test",
      workspaceSynced: true,
      joinedBySignedInAccount: false,
    });
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access: "edit" } }));
    const note = await screen.findByTestId("about-access-other-account");
    expect(note.textContent).toBe("Signed in as another account");
    expect(screen.queryByTestId("about-access-failed")).toBeNull();
    // A Members read started before the account check answered reports nothing of its own.
    expect(document.body.textContent).not.toContain("dohc could not load Members.");
  });

  it("shows no Group composer at Comment while another account is signed in", async () => {
    const bridge = makeShareBridge();
    bridge.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      email: "lee@dohc.test",
      serverUrl: "https://cloud.dohc.test",
      workspaceSynced: true,
      joinedBySignedInAccount: false,
    });
    bridge.listChatChannels.mockResolvedValue({
      channels: [
        {
          id: "launch",
          name: "Launch team",
          slug: "launch-team",
          kind: "channel",
          createdAtMs: 1,
          updatedAtMs: 1,
          threadCount: 1,
          unreadCount: 0,
          wireId: "launch",
        },
      ],
      fileThreads: [],
    });
    bridge.listChannelThreads.mockResolvedValue({ threads: [] });
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access: "comment" } }));
    await waitFor(() =>
      expect(screen.getByTestId("sync-status").textContent).toBe("Another account signed in"),
    );
    fireEvent.click(await screen.findByTestId("activity-chats"));
    fireEvent.click(await screen.findByTestId("chats-open-tab"));
    fireEvent.click(await screen.findByTestId("chats-channel"));
    expect((await screen.findByTestId("chats-readonly-note")).textContent).toBe(
      "Only the account that joined posts here.",
    );
    expect(screen.queryByTestId("chats-new-thread-composer")).toBeNull();
  });

  function withGroup(
    access: "view" | "comment" | "edit",
    checked: Awaited<ReturnType<ReturnType<typeof makeShareBridge>["checkSharedViewAccess"]>>,
    uiState?: Parameters<typeof makeShareBridge>[0],
  ) {
    const bridge = makeShareBridge(uiState);
    bridge.listChatChannels.mockResolvedValue({
      channels: [
        {
          id: "launch",
          name: "Launch team",
          slug: "launch-team",
          kind: "channel",
          createdAtMs: 1,
          updatedAtMs: 1,
          threadCount: 1,
          unreadCount: 0,
          wireId: "launch",
        },
      ],
      fileThreads: [],
    });
    bridge.listChannelThreads.mockResolvedValue({ threads: [] });
    bridge.checkSharedViewAccess.mockResolvedValue(checked);
    vi.stubGlobal("dohcDesktop", bridge);
    // The view keeps the role the relay last named; the check names it again.
    const role = "role" in checked ? checked.role : undefined;
    render(
      shell(bridge, {
        ...JOINED,
        shareView: { ...JOINED.shareView!, access, ...(role ? { role } : {}) },
      }),
    );
    return bridge;
  }

  it.each(["comment", "edit"] as const)(
    "posts in a Group at %s, with no New group for a member",
    async (access) => {
      const bridge = withGroup(access, { status: "current", access, role: "member" });
      fireEvent.click(await screen.findByTestId("activity-chats"));
      fireEvent.click(await screen.findByTestId("chats-open-tab"));
      expect((await screen.findByTestId("chats-channel")).textContent).toContain("Launch team");
      expect(screen.queryByTestId("chats-off")).toBeNull();
      await waitFor(() => expect(bridge.checkSharedViewAccess).toHaveBeenCalled());
      expect(screen.queryByTestId("chats-new-channel")).toBeNull();
      fireEvent.click(screen.getByTestId("chats-channel"));
      expect(await screen.findByTestId("chats-new-thread-composer")).toBeTruthy();
      expect(screen.queryByTestId("chats-readonly-note")).toBeNull();
      expect(screen.queryByTestId("chats-share-channel")).toBeNull();
    },
  );

  it("names a Group's restored tab before the tab is shown", async () => {
    const launch = chatTabPath({ kind: "channel", id: "launch" });
    withGroup(
      "comment",
      { status: "current", access: "comment", role: "member" },
      Promise.resolve(storedStateWithTabs(["a.md", launch], "a.md")),
    );
    await waitFor(() =>
      expect(screen.getByTestId(editorTabTestId(launch)).textContent).toContain("Launch team"),
    );
  });

  it("shows no composer at View, only the line that says who posts", async () => {
    withGroup("view", { status: "current", access: "view", role: "member" });
    fireEvent.click(await screen.findByTestId("activity-chats"));
    fireEvent.click(await screen.findByTestId("chats-open-tab"));
    fireEvent.click(await screen.findByTestId("chats-channel"));
    const note = await screen.findByTestId("chats-readonly-note");
    expect(note.textContent).toBe("Only admins and the owner post in Launch team.");
    expect(screen.queryByTestId("chats-new-thread-composer")).toBeNull();
    // The line sits below the posts, where the composer would be.
    const feed = screen.getByTestId("chats-feed-column");
    expect(note.closest('[data-testid="chats-feed-column"]')).toBeNull();
    expect(feed.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers New group to an admin once the relay names the role", async () => {
    withGroup("view", { status: "current", access: "view", role: "admin" });
    fireEvent.click(await screen.findByTestId("activity-chats"));
    fireEvent.click(await screen.findByTestId("chats-open-tab"));
    expect(await screen.findByTestId("chats-new-channel")).toBeTruthy();
  });

  // The view keeps the role from when it opened, so New group does not wait
  // for the access check.
  it("offers New group to an admin before the access check answers", async () => {
    const bridge = makeShareBridge();
    bridge.listChatChannels.mockResolvedValue({ channels: [], fileThreads: [] });
    bridge.checkSharedViewAccess.mockReturnValue(new Promise(() => undefined));
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, role: "admin" } }));
    fireEvent.click(await screen.findByTestId("activity-chats"));
    fireEvent.click(await screen.findByTestId("chats-open-tab"));
    expect(await screen.findByTestId("chats-new-channel")).toBeTruthy();
  });

  // A joined workspace reaches its server through the share's access check,
  // and its sync status can read "synced" while the Members read failed.
  it("reads the Delete role again when the access check answers after a failed read", async () => {
    const bridge = makeShareBridge();
    type MembersAnswer = Awaited<ReturnType<typeof bridge.workspaceMembers>>;
    type AccessAnswer = Awaited<ReturnType<typeof bridge.checkSharedViewAccess>>;
    const firstRead = Promise.withResolvers<MembersAnswer>();
    const secondRead = Promise.withResolvers<MembersAnswer>();
    const access = Promise.withResolvers<AccessAnswer>();
    const current = { status: "current", access: "comment", role: "member" } as const;
    bridge.workspaceMembers.mockReturnValueOnce(firstRead.promise);
    bridge.workspaceMembers.mockReturnValue(secondRead.promise);
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, role: "member" } }));
    await waitFor(() => expect(bridge.workspaceMembers).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(bridge.checkSharedViewAccess).toHaveBeenCalled());

    const recoveryStarted = Promise.withResolvers<void>();
    bridge.checkSharedViewAccess.mockImplementationOnce(() => {
      recoveryStarted.resolve();
      return access.promise;
    });
    await act(async () => {
      fireEvent(window, new Event("online"));
      await recoveryStarted.promise;
    });
    await act(async () => {
      firstRead.reject(new Error("offline"));
      await firstRead.promise.catch(() => undefined);
      access.resolve(current);
      await access.promise;
    });
    expect(bridge.workspaceMembers).toHaveBeenCalledTimes(2);

    async function checkAgain() {
      const started = Promise.withResolvers<void>();
      bridge.checkSharedViewAccess.mockImplementationOnce(async () => {
        started.resolve();
        return current;
      });
      await act(async () => {
        fireEvent(window, new Event("online"));
        await started.promise;
      });
    }

    await checkAgain();
    expect(bridge.workspaceMembers).toHaveBeenCalledTimes(2);
    await act(async () => {
      secondRead.resolve({
        status: "ready",
        view: {
          workspaceId: "relay-ws",
          workspaceName: "Community",
          viewer: { memberId: "member-me", role: "member" },
          memberLevel: "comment",
          inviteLink: null,
          groupRules: null,
          folderRules: null,
          people: [],
        },
      });
      await secondRead.promise;
    });
    await checkAgain();
    expect(bridge.workspaceMembers).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["comment", "member", false, false],
    ["edit", "member", true, false],
    ["edit", "admin", true, true],
  ] as const)(
    "at %s, a %s gets New page %s and New folder %s in the Explorer",
    async (access, role, page, folder) => {
      const bridge = withGroup(access, { status: "current", access, role });
      await waitFor(() => expect(bridge.checkSharedViewAccess).toHaveBeenCalled());
      const header = within(await screen.findByTestId("explorer-files-header"));
      await waitFor(() =>
        expect(header.queryByRole("button", { name: "New folder" }) !== null).toBe(folder),
      );
      expect(header.queryByRole("button", { name: "New page" }) !== null).toBe(page);
      expect(header.queryByRole("button", { name: "New file" })).toBeNull();
    },
  );

  it("applies a level change at once, with a toast and a Notices row", async () => {
    const bridge = withGroup("comment", {
      status: "current",
      access: "view",
      role: "member",
      levelChanged: true,
    });
    const toast = await screen.findByTestId("workspace-shell-notice");
    expect(toast.textContent).toContain("Members can now view only.");
    expect(screen.getByTestId("notice-toasts").contains(toast)).toBe(true);
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(
      await within(screen.getByTestId("notice-center")).findByText("Members can now view only."),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("activity-chats"));
    fireEvent.click(await screen.findByTestId("chats-open-tab"));
    fireEvent.click(await screen.findByTestId("chats-channel"));
    expect((await screen.findByTestId("chats-readonly-note")).textContent).toBe(
      "Only admins and the owner post in Launch team.",
    );
    expect(screen.queryByTestId("chats-new-thread-composer")).toBeNull();
    expect(bridge.checkSharedViewAccess).toHaveBeenCalled();
  });

  it("shows the new level in About's Access at once", async () => {
    const bridge = withGroup(
      "comment",
      { status: "current", access: "view", role: "member", levelChanged: true },
      Promise.resolve({ ...storedStateWithTabs(["a.md"]), aboutVisible: true }),
    );
    bridge.getObjectAccess.mockImplementation(async (input) => ({
      ref: input.ref,
      visibility: "visible" as const,
      unknownReason: null,
      checkedAtMs: 0,
      freshness: "fresh" as const,
      nextCursor: null,
      coverage: {
        kind: "received-own-grant" as const,
        complete: true,
        observation: "interval" as const,
      },
      rows: [
        {
          kind: "share" as const,
          shareId: "share-1",
          grantId: "grant-1",
          via: "received" as const,
          granterUserId: "ana",
          granterEmail: null,
          recipientUserId: "sam",
          recipientEmail: null,
          subjectName: "Community",
          sharerName: "Ana",
          selector: { kind: "workspace" as const, role: "member" as const },
          access: "comment" as const,
          status: "active" as const,
          generation: 1,
        },
      ],
    }));
    await screen.findByTestId("workspace-shell-notice");
    // A file's Access starts open.
    const row = await screen.findByTestId("about-access-row");
    expect(within(row).getByText("Can view")).toBeTruthy();
  });

  it("names who changed the level in the toast and its Notices row", async () => {
    withGroup("comment", {
      status: "current",
      access: "view",
      role: "member",
      levelChanged: true,
      levelChangedBy: "Ana",
    });
    const toast = await screen.findByTestId("workspace-shell-notice");
    expect(toast.textContent).toContain("Ana now lets members view only.");
    // Less access is a change of state, not a success, and not a failure: it has nothing to report.
    expect(toast.querySelector(".text-warning")).not.toBeNull();
    expect(toast.querySelector(".text-success")).toBeNull();
    expect(within(toast).queryByRole("button", { name: /Details/ })).toBeNull();
    expect(within(toast).queryByRole("button", { name: /Copy/ })).toBeNull();
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(
      await within(screen.getByTestId("notice-center")).findByText(
        "Ana now lets members view only.",
      ),
    ).toBeTruthy();
  });

  // The ended band says what the copy still allows, so the lowered level no longer applies.
  it("takes back the lowered level's toast and row once the membership ends", async () => {
    const bridge = makeShareBridge();
    bridge.checkSharedViewAccess.mockResolvedValueOnce({
      status: "current",
      access: "view",
      role: "member",
      levelChanged: true,
      levelChangedBy: "Ana",
    });
    vi.stubGlobal("dohcDesktop", bridge);
    const { rerender } = render(shell(bridge, JOINED));
    const toasts = () => screen.queryByTestId("notice-toasts")?.textContent ?? "";
    await waitFor(() => expect(toasts()).toContain("Ana now lets members view only."));
    rerender(shell(bridge, ENDED));
    await waitFor(() => expect(toasts()).not.toContain("Ana now lets members view only."));
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(
      within(screen.getByTestId("notice-center")).queryByText("Ana now lets members view only."),
    ).toBeNull();
  });

  it("says nothing when the check finds the level it already had", async () => {
    const bridge = withGroup("comment", { status: "current", access: "comment", role: "member" });
    await waitFor(() => expect(bridge.checkSharedViewAccess).toHaveBeenCalled());
    expect(screen.queryByTestId("workspace-shell-notice")).toBeNull();
  });

  // File comments follow the member's level, like Groups do.
  it.each(["comment", "edit"] as const)("offers Comment on this file at %s", async (access) => {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, access } }));
    expect(await screen.findByTestId("linked-chat-new")).toBeTruthy();
    expect(screen.queryByTestId("linked-chat-readonly-note")).toBeNull();
  });

  it.each([
    ["at View", { access: "view" as const }, "Only people who can comment post here."],
    // The band says the membership ended, so Comments does not say it again.
    ["after the membership ends", { ended: true }, "Comments are read-only."],
  ])("says who comments %s, with no comment control", async (_, change, note) => {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, { ...JOINED, shareView: { ...JOINED.shareView!, ...change } }));
    const shown = await screen.findByTestId("linked-chat-readonly-note");
    expect(shown.textContent).toBe(note);
    // The lock of the Read-only mark shows the reason before the words do.
    expect(shown.querySelector("svg.lucide-lock")).not.toBeNull();
    expect(screen.queryByTestId("linked-chat-new")).toBeNull();
  });

  // Members says once that another account is signed in. Collections need
  // the account that joined, so they add no toast or row of their own.
  it.each([
    [true, 1],
    [false, 0],
  ])(
    "reports a failed Collections read when the account matches (%s) %i times",
    async (matches, toasts) => {
      const bridge = makeShareBridge();
      bridge.cloudStatus.mockResolvedValue({
        connected: true,
        settled: true,
        email: "lee@dohc.test",
        serverUrl: "https://cloud.dohc.test",
        workspaceSynced: true,
        joinedBySignedInAccount: matches,
      });
      bridge.dataset.mockRejectedValue(new Error("Collection access or rules changed."));
      vi.stubGlobal("dohcDesktop", bridge);
      render(shell(bridge, JOINED));
      await waitFor(() => expect(bridge.dataset).toHaveBeenCalled());
      await waitFor(() => expect(bridge.cloudStatus).toHaveBeenCalled());
      // The failed read and the status settle before the toasts are counted.
      await act(async () => {
        await bridge.dataset.mock.results[0]!.value.catch(() => undefined);
        await bridge.cloudStatus.mock.results[0]!.value;
      });
      await waitFor(() =>
        expect(screen.queryAllByText(/dohc could not read Collections/)).toHaveLength(toasts),
      );
    },
  );

  // Every read and write needs the account that joined. The workspace says
  // so once, titled with what failed, and offers the step that fixes it.
  it("says once that another account is signed in, with Switch account and no Try again", async () => {
    const bridge = makeShareBridge(
      Promise.resolve({ ...storedStateWithTabs(["a.md"]), aboutVisible: true }),
    );
    bridge.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      email: "lee@dohc.test",
      serverUrl: "https://cloud.dohc.test",
      workspaceSynced: true,
      joinedBySignedInAccount: false,
    });
    bridge.refreshSharedView.mockResolvedValue({
      ok: false,
      probed: true,
      changedPaths: 0,
      errorKind: "unauthorized",
      errorMessage: "Sign in to the account that received this share.",
    });
    bridge.workspaceMembers.mockRejectedValue(
      new Error(
        "This computer is signed in to a different account than the one the owner invited.",
      ),
    );
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, JOINED));
    await waitFor(() => expect(bridge.workspaceMembers).toHaveBeenCalled());
    await waitFor(() => expect(bridge.refreshSharedView).toHaveBeenCalled());
    await act(async () => {
      await bridge.workspaceMembers.mock.results[0]!.value.catch(() => undefined);
    });
    const toasts = screen.getByTestId("notice-toasts");
    const toast = await waitFor(() => {
      const shown = within(toasts).getByTestId("workspace-shell-error");
      expect(shown.textContent).toContain("dohc could not sync Community");
      return shown;
    });
    expect(toast.textContent).toContain(
      "This computer is signed in as lee@dohc.test, not the account the owner invited.",
    );
    expect(within(toast).getByRole("button", { name: "Switch account" })).toBeTruthy();
    expect(within(toast).queryByRole("button", { name: "Try again" })).toBeNull();
    // The title bar's sync mark needs the person too, not a green dot.
    expect(screen.getByTestId("sync-status").textContent).toBe("Another account signed in");
    await waitFor(() =>
      expect(within(toasts).getAllByTestId("workspace-shell-error")).toHaveLength(1),
    );
    expect(document.body.textContent).not.toContain(
      "This computer is signed in to a different account than the one the owner invited.",
    );
    expect(document.body.textContent).not.toContain("does not record");
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    const rows = within(screen.getByTestId("notice-center"))
      .getAllByRole("listitem")
      .filter((row) => row.textContent?.includes("dohc could not sync Community"));
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByRole("button", { name: "Switch account" })).toBeTruthy();
  });

  it("keeps counting direct messages on the Chats rail after the membership ends, and stops reading its chats", async () => {
    const bridge = makeShareBridge();
    bridge.listChatUnread = vi.fn(async () => ({
      chats: [{ channelId: "general", kind: "channel" as const, unreadCount: 4 }],
    }));
    bridge.directConversations = vi.fn(async () => ({
      available: true as const,
      viewerId: "ana",
      scope: "a".repeat(64),
      conversations: [
        {
          conversationId: "conversation-sam",
          person: { personId: "sam", name: "Sam", blocked: false },
          last: {
            seq: 2,
            messageId: "m-2",
            authorId: "sam",
            authorName: "Sam",
            body: "Still there?",
            createdAtMs: 1,
          },
          unread: 2,
        },
      ],
    })) as never;
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, ENDED));

    await waitFor(() => expect(screen.getByTestId("activity-chats-count").textContent).toBe("2"));
    fireEvent.click(screen.getByTestId("activity-chats"));
    await waitFor(() => expect(screen.getByTestId("explorer-chat-unread").textContent).toBe("2"));
    expect(screen.getByTestId("explorer-chat-row").textContent).toContain("Sam");
    expect(bridge.listChatUnread).not.toHaveBeenCalled();
  });

  it("shows the ended band and keeps the copy readable after the membership ends", async () => {
    const bridge = makeShareBridge();
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready" as const, rules: [] },
      files: [{ path: "plan.md", kind: "file" }],
      folders: [],
    });
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, ENDED));
    const band = await screen.findByTestId("shared-view-banner");
    expect(band.dataset.ended).toBe("true");
    // The title bar no longer claims the copy syncs.
    expect(screen.getByTestId("sync-status").getAttribute("title")).toBe(
      "Not syncing. This copy stays on this computer.",
    );
    expect(band.textContent).toBe(
      "Your membership ended. This copy stays on this computer, and your direct messages stay open. Ask the owner to invite you again to keep working in it.",
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("tree-row").some((row) => row.dataset.path === "plan.md")).toBe(
        true,
      ),
    );
    expect(screen.queryByTestId("shared-view-refresh")).toBeNull();
    expect(screen.queryByTestId("share-changes-send")).toBeNull();
    fireEvent.click(screen.getByTestId("workspace-switcher"));
    expect(screen.queryByTestId("workspace-switcher-level")).toBeNull();
    expect(bridge.refreshSharedView).not.toHaveBeenCalled();
  });
});
