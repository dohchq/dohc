// @vitest-environment jsdom
import { ObserverStub } from "./DesktopWorkspaceShell.testSupport";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "./DesktopWorkspaceShell";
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

  // F2, Delete and drag follow the rule main's Files menu follows, so none starts a change main refuses.
  it.each([
    ["at View", "view", true, false],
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

  // Main refuses a joined workspace's save under another account, so a text,
  // code, JSON or CSV file is read-only too: an edit changes nothing, and
  // neither autosave nor Save sends a write. That holds when the file opens
  // that way and when another account signs in with it open. The second case
  // first edits as the joined account, so the edit path is known to write.
  it.each([
    ["opened while another account is signed in", "notes.txt", false],
    ["open when another account signs in", "notes.txt", true],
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
