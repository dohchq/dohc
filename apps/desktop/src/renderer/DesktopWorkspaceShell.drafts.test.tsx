// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import type {
  SwitchWorkspaceVersionResult,
  EngineYDocSaveStateEvent,
  WorkspaceUiState,
} from "../ipc/bridgeContract";
import type { Workspace } from "./DesktopWorkspaceShell";
import {
  CollectionFieldWriteHost,
  collectionWriteFailures,
  discardCollectionFieldWrite,
  enqueueCollectionFieldWrite,
  hasPendingCollectionFieldWrites,
} from "./collections/recordFieldWrites";
import { deferred, type Deferred } from "../testing/deferred";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  OTHER_WORKSPACE,
  SYNC_STATUS,
  storedStateWithTabs,
  recordDocUpdate,
  makeBridge,
  renderShell,
  enterMarkdownSource,
  holdHistory,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";

async function openDirtyMarkdown(bridge: ReturnType<typeof makeBridge>): Promise<{
  user: ReturnType<typeof userEvent.setup>;
  editor: HTMLElement;
}> {
  const user = userEvent.setup();
  renderShell(holdHistory(bridge));
  const row = (await screen.findAllByTestId("tree-row")).find(
    (candidate) => candidate.dataset.path === "a.md",
  )!;
  await user.click(row);
  await screen.findByTestId("view-markdown");
  const editor = await enterMarkdownSource(user);
  await user.click(editor);
  await user.paste("Draft!");
  await waitFor(() => expect(savingEditors()).toHaveLength(1));
  return { user, editor };
}

function savingEditors() {
  return screen
    .queryAllByTestId("markdown-save-state")
    .filter((chip) => chip.dataset.state === "saving");
}

describe("workspace switch admission", () => {
  describe("after the selection moves on", () => {
    // One mounted shell changes workspace, so only the admission gate can stop
    // an obsolete read. Each open waits for the test; GET answers with a tab
    // named for its workspace.
    function heldOpens() {
      const opens: Array<{ workspaceId: string; status: Deferred<typeof SYNC_STATUS> }> = [];
      const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
        openWorkspace: vi.fn((payload: { workspaceId: string }) => {
          const status = deferred<typeof SYNC_STATUS>();
          opens.push({ workspaceId: payload.workspaceId, status });
          return status.promise;
        }),
        getWorkspaceUiState: vi.fn(async (payload: { workspaceId: string }) =>
          storedStateWithTabs([payload.workspaceId === WORKSPACE.workspaceId ? "a.md" : "b.md"]),
        ),
      });
      const shell = (workspace: Workspace) => (
        <DesktopWorkspaceShell
          workspace={workspace}
          workspaces={[WORKSPACE, OTHER_WORKSPACE]}
          {...shellBootstrapProps(bridge)}
          onSwitchWorkspace={() => {}}
        />
      );
      const release = async (index: number) => {
        await act(async () => opens[index]!.status.resolve(SYNC_STATUS));
      };
      vi.stubGlobal("dohcDesktop", bridge);
      return { bridge, opens, shell, release };
    }

    it("keeps B preparing when A's read answers late", async () => {
      const { bridge, opens, shell, release } = heldOpens();
      const reads: Array<Deferred<WorkspaceUiState>> = [];
      bridge.getWorkspaceUiState.mockImplementation(() => {
        const read = deferred<WorkspaceUiState>();
        reads.push(read);
        return read.promise;
      });
      const view = render(shell(WORKSPACE));
      await waitFor(() => expect(opens).toHaveLength(1));
      await release(0);
      await waitFor(() => expect(reads).toHaveLength(1));
      view.rerender(shell(OTHER_WORKSPACE));
      await waitFor(() => expect(opens).toHaveLength(2));
      await release(1);
      await waitFor(() => expect(reads).toHaveLength(2));
      expect(bridge.getWorkspaceUiState).toHaveBeenNthCalledWith(1, {
        workspaceId: WORKSPACE.workspaceId,
      });
      expect(bridge.getWorkspaceUiState).toHaveBeenNthCalledWith(2, {
        workspaceId: OTHER_WORKSPACE.workspaceId,
      });
      await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));

      const [late, current] = reads as [Deferred<WorkspaceUiState>, Deferred<WorkspaceUiState>];
      await act(async () => {
        late.resolve(storedStateWithTabs(["a.md"]));
        await late.promise;
      });
      expect(screen.getByTestId("workspace-preparing")).toBeTruthy();
      expect(screen.queryByTestId("tab-a.md")).toBeNull();

      await act(async () => {
        current.resolve(storedStateWithTabs(["b.md"]));
        await current.promise;
      });
      expect(await screen.findByTestId("tab-b.md")).toBeTruthy();
      expect(screen.queryByTestId("workspace-preparing")).toBeNull();
    });
  });
});

describe("collection input during a version switch", () => {
  it.each(["success", "failure"] as const)(
    "retains late input after switch %s without crossing versions",
    async (outcome) => {
      const user = userEvent.setup();
      const bridge = makeBridge(Promise.resolve(null));
      let activeVersionId = "main";
      bridge.listWorkspaceVersions = vi.fn(async () => ({
        versions: [
          {
            id: "main",
            name: "Main",
            kind: "main" as const,
            createdAtMs: 0,
            canMergeIntoMain: false,
          },
          {
            id: "v2",
            name: "Draft two",
            kind: "named" as const,
            createdAtMs: 1,
            canMergeIntoMain: true,
          },
        ],
        activeVersionId,
      }));
      const switching = deferred<SwitchWorkspaceVersionResult>();
      bridge.switchWorkspaceVersion = vi.fn(() => switching.promise);
      renderShell(bridge);
      await user.click(await screen.findByTestId("version-menu-button"));
      const target = (await screen.findAllByTestId("version-item")).find(
        (item) => item.dataset.versionId === "v2",
      );
      await user.click(target!);
      await waitFor(() => expect(bridge.switchWorkspaceVersion).toHaveBeenCalledOnce());
      const change = {
        recordId: "rec-1",
        recordPath: "tasks/one.md",
        field: "status",
        value: "done",
      };
      act(() => {
        expect(enqueueCollectionFieldWrite(WORKSPACE.workspaceId, "tasks", change)).toBe(false);
      });
      await act(async () => {
        if (outcome === "success") {
          activeVersionId = "v2";
          switching.resolve({ activeVersionId, changedFileCount: 1 });
        } else {
          switching.reject(new Error("switch failed"));
        }
        await switching.promise.catch(() => undefined);
      });
      await waitFor(() => {
        expect(screen.getByTestId("collection-write-retry")).toHaveProperty(
          "disabled",
          outcome === "success",
        );
        if (outcome === "success") expect(screen.getByTestId("collection-write-copy")).toBeTruthy();
      });
      expect(collectionWriteFailures()[0]?.change).toEqual(change);
    },
  );
});

describe("workspace admission over collection writes", () => {
  // Models main's authority the way engineYDocSessionIpc holds it: a record
  // session opens only for the workspace `openWorkspace` last admitted. If
  // the shell admits B while A's accepted write is still queued, the write's
  // open lands after the revocation and fails — exactly the data loss the
  // admission gate exists to prevent.
  function admissionHarness() {
    const admitted = { workspaceId: WORKSPACE.workspaceId };
    const openGates = new Map<string, Promise<void>>();
    const sessions = new Map<string, string>();
    const saveListeners = new Set<(event: EngineYDocSaveStateEvent) => void>();
    const openAvailability = { available: true };
    const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
      openWorkspace: vi.fn(async (payload: { workspaceId: string }) => {
        admitted.workspaceId = payload.workspaceId;
        return SYNC_STATUS;
      }),
      openEngineYDocSession: vi.fn(
        async (payload: { workspaceId: string; path: string; sessionId: string }) => {
          await openGates.get(payload.path);
          if (!openAvailability.available || payload.workspaceId !== admitted.workspaceId) {
            return { available: false };
          }
          sessions.set(payload.path, payload.sessionId);
          return {
            available: true,
            initialUpdate: recordDocUpdate(RECORD_EDIT.recordId),
            lineageGeneration: 1,
          };
        },
      ),
      applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
      closeEngineYDocSession: vi.fn(async () => undefined),
      onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
      onEngineYDocOwnerHandoff: () => () => undefined,
      prepareEngineYDocOwnerHandoff: async () => undefined,
      onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
      onEngineYDocSaveState: vi.fn((listener: (event: EngineYDocSaveStateEvent) => void) => {
        saveListeners.add(listener);
        return () => saveListeners.delete(listener);
      }),
    });
    const shell = (workspace: Workspace) => (
      <>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          key={workspace.workspaceId}
          workspace={workspace}
          workspaces={[WORKSPACE, OTHER_WORKSPACE]}
          {...shellBootstrapProps(bridge)}
          onSwitchWorkspace={() => {}}
        />
      </>
    );
    vi.stubGlobal("dohcDesktop", bridge);
    return { bridge, openGates, sessions, saveListeners, openAvailability, shell };
  }

  const RECORD_EDIT = {
    recordId: "rec-1",
    recordPath: "tasks/one.md",
    field: "done",
    value: true,
  };

  it("keeps the destination workspace's queued edit when the previous workspace times out", async () => {
    const harness = admissionHarness();
    const oldOpen = deferred<void>();
    const nextOpen = deferred<void>();
    harness.openGates.set("tasks/one.md", oldOpen.promise);
    harness.openGates.set("tasks/two.md", nextOpen.promise);
    const view = render(harness.shell(WORKSPACE));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    act(() => {
      enqueueCollectionFieldWrite(WORKSPACE.workspaceId, "tasks", RECORD_EDIT);
      enqueueCollectionFieldWrite(OTHER_WORKSPACE.workspaceId, "tasks", {
        ...RECORD_EDIT,
        recordPath: "tasks/two.md",
      });
    });
    await waitFor(() => expect(harness.bridge.openEngineYDocSession).toHaveBeenCalled());
    harness.bridge.openWorkspace.mockClear();
    vi.useFakeTimers();
    try {
      view.rerender(harness.shell(OTHER_WORKSPACE));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(collectionWriteFailures().map((failure) => failure.workspaceId)).toEqual([
        WORKSPACE.workspaceId,
      ]);
      expect(hasPendingCollectionFieldWrites()).toBe(true);
      expect(harness.bridge.openWorkspace).not.toHaveBeenCalled();
      act(() => discardCollectionFieldWrite(collectionWriteFailures()[0]!.id));
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() =>
      expect(harness.bridge.openWorkspace).toHaveBeenCalledWith({
        workspaceId: OTHER_WORKSPACE.workspaceId,
      }),
    );
    await act(async () => {
      oldOpen.resolve();
      nextOpen.resolve();
    });
    await waitFor(() => expect(harness.bridge.applyEngineYDocUpdate).toHaveBeenCalled());
    act(() => {
      const sessionId = harness.sessions.get("tasks/two.md")!;
      for (const listener of [...harness.saveListeners])
        listener({
          sessionId,
          workspaceId: "ws-1",
          path: "notes/a.md",
          state: { kind: "saved-here" },
          seq: 1,
        });
    });
    await waitFor(() => expect(hasPendingCollectionFieldWrites()).toBe(false));
    expect(collectionWriteFailures()).toHaveLength(0);
  });

  it("blocks admission when A's write fails during the wait", async () => {
    const harness = admissionHarness();
    const gate = deferred<void>();
    harness.openGates.set("tasks/one.md", gate.promise);
    const view = render(harness.shell(WORKSPACE));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    act(() => {
      enqueueCollectionFieldWrite(WORKSPACE.workspaceId, "tasks", RECORD_EDIT);
    });
    await waitFor(() => expect(harness.bridge.openEngineYDocSession).toHaveBeenCalled());
    harness.bridge.openWorkspace.mockClear();

    view.rerender(harness.shell(OTHER_WORKSPACE));
    await act(async () => {});
    expect(harness.bridge.openWorkspace).not.toHaveBeenCalled();

    harness.openAvailability.available = false;
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(collectionWriteFailures()).toHaveLength(1));
    await screen.findByTestId("workspace-open-failed");
    expect(harness.bridge.openWorkspace).not.toHaveBeenCalled();

    act(() => {
      discardCollectionFieldWrite(collectionWriteFailures()[0]!.id);
    });
    await waitFor(() =>
      expect(harness.bridge.openWorkspace).toHaveBeenCalledWith({
        workspaceId: OTHER_WORKSPACE.workspaceId,
      }),
    );
  });
});

describe("dirty tab close boundaries", () => {
  it("keeps the active tab mounted when its flush fails", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.writeWorkspaceText = vi.fn(async () => {
      throw new Error("disk full");
    });
    const { user, editor } = await openDirtyMarkdown(bridge);

    await user.click(
      within(screen.getByTestId("tab-a.md")).getByRole("button", {
        name: "Close a",
      }),
    );

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalled());
    expect(screen.getByTestId("tab-a.md")).toBeTruthy();
    expect(editor.isConnected).toBe(true);
    expect(editor.textContent).toContain("Draft!");
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain("disk full");
  });
});

describe("explorer destructive change flush boundaries", () => {
  it("does not delete a file when the active draft flush fails", async () => {
    const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
      deleteWorkspacePath: vi.fn(async () => undefined),
    });
    bridge.writeWorkspaceText = vi.fn(async () => {
      throw new Error("disk full");
    });
    const { user, editor } = await openDirtyMarkdown(bridge);
    const row = (await screen.findAllByTestId("tree-row")).find(
      (candidate) => candidate.dataset.path === "a.md",
    )!;

    await user.click(row);
    await user.keyboard("{Delete}");

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalled());
    expect(bridge.deleteWorkspacePath).not.toHaveBeenCalled();
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain("disk full");
    expect(screen.getByTestId("tab-a.md")).toBeTruthy();
    expect(editor.isConnected).toBe(true);
  });
});

describe("set-aside draft recovery", () => {
  it("shows main drafts on open and exposes each survivor through Notices Copy and Dismiss", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("crypto", webcrypto);
    const bridge = makeBridge(Promise.resolve(null));
    const first = {
      recordId: "a".repeat(64),
      path: "deleted/gone.md",
      objectId: "object",
      text: "First main copy",
      updateBase64: "AAA=",
    };
    const second = {
      ...first,
      recordId: "b".repeat(64),
      text: "Unseen main copy",
      updateBase64: "AAE=",
    };
    bridge.listLiveDraftRecovery.mockResolvedValue([first]);
    bridge.discardLiveDraftRecovery.mockResolvedValueOnce([second]).mockResolvedValueOnce([]);
    renderShell(bridge);
    await screen.findByTestId("file-tree");
    await user.click(await screen.findByTestId("notice-center-toggle"));
    await screen.findByTestId("notice-set-aside-edits");
    await user.click(screen.getByTestId("recovery-list-copy"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(first.text));
    await user.click(screen.getByTestId("recovery-dismiss"));
    await user.click(screen.getByTestId("recovery-dismiss-confirm"));
    await waitFor(() => expect(bridge.discardLiveDraftRecovery).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getAllByTestId("recovery-list-row")).toHaveLength(1));
    await user.click(screen.getByTestId("recovery-list-copy"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(second.text));
    await user.click(screen.getByTestId("recovery-dismiss"));
    await user.click(screen.getByTestId("recovery-dismiss-confirm"));
    await waitFor(() => expect(screen.queryByTestId("notice-set-aside-edits")).toBeNull());
    expect(bridge.listLiveDraftRecovery).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE.workspaceId,
    });
    expect(bridge.discardLiveDraftRecovery.mock.calls.map(([input]) => input.recordId)).toEqual([
      first.recordId,
      second.recordId,
    ]);
  });

  // Most tests capture a draft before the shell mounts, and the draft store
  // reads the platform from the bridge. `renderShell` replaces this stub.
  beforeEach(() => {
    vi.stubGlobal("dohcDesktop", { platform: "linux" });
  });

  function withTwoVersions(bridge: ReturnType<typeof makeBridge>) {
    bridge.listWorkspaceVersions = vi.fn(async () => ({
      versions: [
        {
          id: "main",
          name: "Main",
          kind: "main" as const,
          createdAtMs: 0,
          canMergeIntoMain: false,
        },
        {
          id: "v2",
          name: "Draft two",
          kind: "named" as const,
          createdAtMs: 1,
          canMergeIntoMain: true,
        },
      ],
      activeVersionId: "main",
    }));
    return bridge;
  }

  async function chooseSecondVersion(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByTestId("version-menu-button"));
    const item = (await screen.findAllByTestId("version-item")).find(
      (candidate) => candidate.dataset.versionId === "v2",
    );
    await user.click(item!);
  }

  it("does not set the draft aside when a failed switch never left the version", async () => {
    const user = userEvent.setup();
    const bridge = withTwoVersions(
      makeBridge(Promise.resolve(storedStateWithTabs(["a.md"], "a.md"))),
    );
    bridge.writeWorkspaceText = vi.fn(async () => {
      throw new Error("disk full");
    });
    renderShell(bridge);

    await screen.findByTestId("view-markdown");
    const editor = await enterMarkdownSource(user);
    await user.type(editor, "Draft!");
    await screen.findByTestId("tab-dirty", {}, { timeout: 5_000 });
    await user.type(editor, " more");
    expect(
      screen.getByTestId("tab-dirty"),
      "sticky: let a saving report clear a failed save's mark. The dot then leaves on every key typed into a file that cannot save.",
    ).toBeTruthy();

    await chooseSecondVersion(user);
    expect((await screen.findByTestId("version-switch-save-confirm")).textContent).toContain(
      "are not saved.",
    );
    await user.click(screen.getByTestId("version-switch-save-continue"));

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalled());
    expect(bridge.switchWorkspaceVersion).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(
        screen.queryByTestId("markdown-open-state"),
        "failed-switch announce: announce the unchanged version from performSwitch's catch. The bookkeeping reopen then sets the draft aside on the same version — the notice appears and the editor loses the text the user could just keep editing.",
      ).toBeNull(),
    );
    expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull();
    expect(
      screen.getByTestId("markdown-editor").querySelector<HTMLElement>(".cm-content")?.textContent,
    ).toContain("Draft!");
  });
});
