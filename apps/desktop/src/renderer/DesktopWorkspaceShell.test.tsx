// @vitest-environment jsdom
import { ObserverStub } from "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { EngineYDocSaveStateEvent } from "../ipc/bridgeContract";
import { type Workspace } from "./DesktopWorkspaceShell";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "./pendingEditorDrafts";
import { loadStoredDrafts } from "./orphanedDraftStorage";
import { deferred } from "../testing/deferred";
import {
  CollectionFieldWriteHost,
  collectionWriteFailures,
  resetCollectionFieldWritesForTests,
} from "./collections/recordFieldWrites";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  STORED_STATE,
  recordDocUpdate,
  makeBridge,
  renderShell,
  shellBootstrapProps,
  SHARE_VIEW,
  OTHER_WORKSPACE,
} from "./DesktopWorkspaceShell.testHarness";

vi.mock("./shell/useWorkspaceListing", { spy: true });

function recovered() {
  return loadStoredDrafts(Date.now(), { bindHandles: false })
    .filter((draft) => draft.workspaceId === WORKSPACE.workspaceId)
    .map(({ path, text }) => ({ path, text }));
}

describe("collection folders", () => {
  // The table virtualizer reads offsetWidth/offsetHeight, which jsdom reports
  // as 0 — no row would render (CollectionPage.test.tsx precedent).
  const offsetDescriptors = {
    offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
    offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ObserverStub);
    vi.stubGlobal("IntersectionObserver", ObserverStub);
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      value: 900,
    });
  });

  afterEach(() => {
    for (const [name, descriptor] of Object.entries(offsetDescriptors)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    }
  });

  async function openTasksWithTitle(bridge: ReturnType<typeof makeBridge>, render: () => unknown) {
    bridge.listWorkspaceFiles = vi.fn(async () => ({
      visibility: { status: "ready" as const, rules: [] },
      files: [],
      folders: ["tasks"],
    }));
    bridge.listCollections = vi.fn(async () => ({
      collections: [
        { path: "tasks", objectId: "object-test", status: "valid" as const, reasons: [] },
      ],
      unclaimedDatasetFolders: [],
    }));
    bridge.getCollection.mockResolvedValue({
      path: "tasks",
      objectId: "object-test",
      status: "valid",
      reasons: [],
      recordCount: 0,
      schema: {
        name: "Tasks",
        description: null,
        fields: [{ name: "title", type: "text" }],
        views: [],
      },
    });
    render();
    const row = await waitFor(() => {
      const row = screen
        .getAllByTestId("tree-row")
        .find((entry) => entry.dataset.path === "tasks" && entry.dataset.collection === "true");
      expect(row).toBeTruthy();
      return row!;
    });
    fireEvent.click(row);
    const editor = () => document.querySelector<HTMLInputElement>("[data-cell-editor] input");
    return async (title: string, leave: "Enter" | null) => {
      fireEvent.click(
        await screen.findByTestId("collection-new-record", undefined, { timeout: 15_000 }),
      );
      await waitFor(() => expect(editor()).not.toBeNull());
      fireEvent.change(editor()!, { target: { value: title } });
      // With no key, the title stays in its open editor: the row is still being typed.
      if (leave) fireEvent.keyDown(editor()!, { key: leave });
    };
  }
  const otherWorkspaceShell = (bridge: ReturnType<typeof makeBridge>) => (
    <>
      <CollectionFieldWriteHost />
      <DesktopWorkspaceShell
        workspace={OTHER_WORKSPACE}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />
    </>
  );

  it("keeps a new row the relay refused when the window switches workspaces before the file listing answers", async () => {
    resetCollectionFieldWritesForTests();
    const bridge = makeBridge(Promise.resolve(null));
    let view!: ReturnType<typeof renderShell>;
    const typeRow = await openTasksWithTitle(bridge, () => {
      view = renderShell(bridge, WORKSPACE, [WORKSPACE, OTHER_WORKSPACE]);
    });
    const listing = deferred<Awaited<ReturnType<typeof bridge.listWorkspaceFiles>>>();
    const refused = {
      path: "tasks/Milk.md",
      recordId: "rec_abcdefghijklmnopqrstuvwxyz",
      delivery: "refused" as const,
      reason: "The owner's server did not accept this record.",
    };
    bridge.createCollectionRecord.mockImplementationOnce(async () => {
      let first = true;
      bridge.listWorkspaceFiles = vi.fn(async () => {
        if (!first)
          return {
            visibility: { status: "ready" as const, rules: [] },
            files: [],
            folders: ["tasks"],
          };
        first = false;
        return listing.promise;
      });
      return refused;
    });
    await typeRow("Milk", "Enter");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledOnce());
    view.rerender(otherWorkspaceShell(bridge));
    await act(async () =>
      listing.resolve({
        visibility: { status: "ready" as const, rules: [] },
        files: [],
        folders: ["tasks"],
      }),
    );
    await waitFor(() =>
      expect(
        collectionWriteFailures().map((failure) => [
          failure.workspaceId,
          failure.collectionPath,
          failure.change.field,
          failure.change.value,
        ]),
      ).toEqual([[WORKSPACE.workspaceId, "tasks", "New record", { title: "Milk" }]]),
    );
    expect(collectionWriteFailures()[0]!.message).toContain(
      "The owner's server did not accept this record.",
    );
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    resetCollectionFieldWritesForTests();
  });

  it("keeps a queued record edit when a file opens while the first save is pending", async () => {
    const user = userEvent.setup();
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listWorkspaceFiles = vi.fn(async () => ({
      visibility: { status: "ready" as const, rules: [] },
      files: [
        { path: "tasks/one.md", kind: "file" as const },
        { path: "tasks/two.md", kind: "file" as const },
        { path: "notes.md", kind: "file" as const },
      ],
      folders: ["tasks"],
    }));
    bridge.listCollections = vi.fn(async () => ({
      collections: [
        { path: "tasks", objectId: "object-test", status: "valid" as const, reasons: [] },
      ],
      unclaimedDatasetFolders: [],
    }));
    bridge.getCollection = vi.fn(async () => ({
      path: "tasks",
      objectId: "object-test",
      status: "valid" as const,
      reasons: [],
      schema: {
        name: "Tasks",
        description: null,
        fields: [
          { name: "title", type: "text" as const },
          { name: "done", type: "checkbox" as const },
        ],
        views: [],
      },
      recordCount: 2,
    }));
    const taskRecord = (id: string, title: string, path: string) => ({
      id,
      path,
      conflicted: false,
      values: [
        {
          field: "title",
          value: title,
          validation: { status: "valid" as const },
          resolvedRelations: [],
        },
        {
          field: "done",
          value: false,
          validation: { status: "valid" as const },
          resolvedRelations: [],
        },
      ],
    });
    bridge.queryCollectionRecords = vi.fn(async () => ({
      collection: { path: "tasks", objectId: "object-test", status: "valid" as const, reasons: [] },
      records: [
        taskRecord("rec-1", "One", "tasks/one.md"),
        taskRecord("rec-2", "Two", "tasks/two.md"),
      ],
      groups: null,
      nextCursor: null,
    }));
    const sessionsByPath = new Map<string, string>();
    const updatesBySession = new Map<string, Uint8Array[]>();
    const saveStateListeners = new Set<(event: EngineYDocSaveStateEvent) => void>();
    const openEngineYDocSession = vi.fn(async (payload: { path: string; sessionId: string }) => {
      if (!payload.path.startsWith("tasks/")) return { available: false };
      sessionsByPath.set(payload.path, payload.sessionId);
      return {
        available: true,
        initialUpdate: recordDocUpdate(payload.path === "tasks/one.md" ? "rec-1" : "rec-2"),
        lineageGeneration: 1,
      };
    });
    const applyEngineYDocUpdate = vi.fn(
      async (payload: { sessionId: string; update: Uint8Array }) => {
        const applied = updatesBySession.get(payload.sessionId) ?? [];
        applied.push(payload.update);
        updatesBySession.set(payload.sessionId, applied);
        return { accepted: true as const };
      },
    );
    Object.assign(bridge, {
      openEngineYDocSession,
      applyEngineYDocUpdate,
      closeEngineYDocSession: vi.fn(async () => undefined),
      onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
      onEngineYDocOwnerHandoff: () => () => undefined,
      prepareEngineYDocOwnerHandoff: async () => undefined,
      onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
      onEngineYDocSaveState: vi.fn((listener: (event: EngineYDocSaveStateEvent) => void) => {
        saveStateListeners.add(listener);
        return () => saveStateListeners.delete(listener);
      }),
    });
    renderShell(bridge);

    const row = await waitFor(() => {
      const candidate = screen
        .getAllByTestId("tree-row")
        .find((entry) => entry.dataset.path === "tasks" && entry.dataset.collection === "true");
      expect(candidate).toBeTruthy();
      return candidate as HTMLElement;
    });
    await user.click(row);
    const collectionPage = within(await screen.findByTestId("collection-page"));
    const checkboxes = await collectionPage.findAllByRole("checkbox", {}, { timeout: 15_000 });
    expect(checkboxes).toHaveLength(2);

    await user.click(checkboxes[0]!);
    await waitFor(() => expect(sessionsByPath.has("tasks/one.md")).toBe(true));
    await waitFor(() =>
      expect(
        updatesBySession.get(sessionsByPath.get("tasks/one.md")!)?.length ?? 0,
      ).toBeGreaterThan(0),
    );

    await user.click(collectionPage.getAllByRole("checkbox")[1]!);

    const fileRow = screen
      .getAllByTestId("tree-row")
      .find((entry) => entry.dataset.path === "notes.md")!;
    await user.click(fileRow);
    await screen.findByTestId("tab-notes.md");
    await waitFor(() => expect(screen.queryByTestId("collection-page")).toBeNull());

    act(() => {
      const sessionId = sessionsByPath.get("tasks/one.md")!;
      for (const listener of [...saveStateListeners]) {
        listener({
          sessionId,
          workspaceId: WORKSPACE.workspaceId,
          path: "tasks/one.md",
          state: { kind: "saved-here" },
          seq: 1,
        });
      }
    });

    await waitFor(() => expect(sessionsByPath.has("tasks/two.md")).toBe(true));
    await waitFor(() => {
      const updates = updatesBySession.get(sessionsByPath.get("tasks/two.md")!) ?? [];
      const probe = new Y.Doc();
      for (const update of updates) Y.applyUpdate(probe, update);
      expect(probe.getMap("frontmatter").get("done")).toBe(true);
    });
  }, 40_000);

  // A View share takes no writes, so every create or import would end in a
  // refusal. Neither the palette nor the application menu offers one.
  it("offers no create or import command from a read-only shared view", async () => {
    const bridge = makeBridge(Promise.resolve(STORED_STATE));
    const user = userEvent.setup();
    const view = renderShell(bridge, SHARE_VIEW);
    await screen.findByTestId("activity-explorer");
    expect(screen.queryByTestId("activity-chats")).toBeNull();
    expect(screen.queryByTestId("activity-chat-list")).toBeNull();
    expect(screen.queryByTestId("activity-sharing")).toBeNull();

    await user.keyboard("{Control>}k{/Control}");
    const palette = await screen.findByTestId("command-palette");
    // The palette renders and lists something, so the misses below are the
    // gate working, not the palette failing to open.
    await within(palette).findByText("Split right");
    for (const label of [
      "New page",
      "New file…",
      "New sketch",
      "New folder",
      "New Collection",
      "Import files",
    ]) {
      expect(within(palette).queryByText(label)).toBeNull();
    }
    await user.keyboard("{Escape}");

    for (const command of ["new-file", "new-folder", "new-collection", "import-files"] as const) {
      act(() => bridge.emitMenuCommand(command));
    }
    await act(async () => {});
    expect(screen.queryByTestId("new-page")).toBeNull();
    expect(screen.queryByLabelText("New folder name")).toBeNull();
    expect(bridge.createWorkspaceFile).not.toHaveBeenCalled();
    expect(bridge.importWorkspaceFiles).not.toHaveBeenCalled();
    // The Collection dialog stays hidden without Edit, so a New collection the
    // menu let through would open only once a registry update grants Edit.
    const editShare: Workspace = {
      ...SHARE_VIEW,
      shareView: { ...SHARE_VIEW.shareView!, access: "edit" },
    };
    view.rerender(
      <>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          workspace={editShare}
          workspaces={[editShare]}
          {...shellBootstrapProps(bridge)}
          onSwitchWorkspace={() => {}}
        />
      </>,
    );
    await act(async () => {});
    expect(screen.queryByTestId("new-collection-dialog")).toBeNull();
  });
});

describe("content search", () => {
  it("shows an invocation failure with a retry instead of zero results", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.searchWorkspace
      .mockRejectedValueOnce(new Error("Workspace root vanished."))
      .mockResolvedValueOnce({ status: "accepted" });
    const user = userEvent.setup();
    renderShell(bridge);

    await user.click(screen.getByTestId("activity-search"));
    // Only the first search fails. A pause while typing can start a search for just "a".
    fireEvent.change(await screen.findByTestId("search-input"), { target: { value: "apples" } });

    const error = await screen.findByTestId("workspace-shell-error");
    expect(error.textContent).toContain(
      "dohc could not search this workspace. Workspace root vanished.",
    );
    expect(screen.queryByTestId("search-summary")).toBeNull();
    expect(screen.queryByTestId("search-empty-state")).toBeNull();

    await user.click(screen.getByTestId("workspace-shell-error-retry"));

    const queries = bridge.searchWorkspace.mock.calls.map(([request]) => request.query);
    expect(queries).toEqual(["apples", "apples"]);
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    expect(screen.getByTestId("search-spinner")).toBeTruthy();
  });
});

describe("palette style invalidation", () => {
  it.each([
    ["quick-open", "p"],
    ["command-palette", "k"],
  ])(
    "keeps the workbench's :last-child match stable when %s opens and closes",
    async (palette, key) => {
      const user = userEvent.setup();
      renderShell(makeBridge(Promise.resolve(null)));
      await screen.findAllByTestId("tree-row");
      const workbench = screen
        .getByTestId("activity-explorer")
        .closest('[data-testid="workspace-shell"] > *');
      expect(workbench).not.toBeNull();
      const wasLast = workbench?.matches(":last-child");

      await user.keyboard(`{Control>}${key}{/Control}`);
      await screen.findByTestId(palette);
      expect(workbench?.matches(":last-child")).toBe(wasLast);
      await user.keyboard("{Escape}");
      expect(screen.queryByTestId(palette)).toBeNull();
      expect(workbench?.matches(":last-child")).toBe(wasLast);
    },
  );
});

describe("Show Files", () => {
  it("takes focus to the tree from the palette command, and leaves it on the rail button", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const user = userEvent.setup();
    renderShell(bridge);
    await screen.findAllByTestId("tree-row");

    await user.click(screen.getByTestId("activity-search"));
    await user.click(screen.getByTestId("activity-explorer"));
    expect(document.activeElement).toBe(screen.getByTestId("activity-explorer"));

    await user.keyboard("{Control>}k{/Control}");
    await screen.findByTestId("command-palette");
    await user.keyboard("Show Files{Enter}");
    expect(document.activeElement?.getAttribute("role")).toBe("treeitem");
  });
});

describe("open editors", () => {
  it("holds a quit for a body typed while its page's file is being created", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const created = deferred<{ path: string }>();
    bridge.createWorkspaceFile.mockImplementationOnce(() => created.promise);
    bridge.readWorkspaceText.mockImplementation(() => deferred<never>().promise);
    const user = userEvent.setup();
    renderShell(bridge);

    await screen.findAllByTestId("tree-row");
    await user.click(
      within(screen.getByTestId("explorer-files-header")).getByLabelText("New page"),
    );
    await user.keyboard("{Enter}Day one");
    await waitFor(() => expect(bridge.createWorkspaceFile).toHaveBeenCalledTimes(1));
    expect(hasPendingEditorDrafts()).toBe(true);

    const settled = settlePendingEditorDrafts();
    await act(async () => created.resolve({ path: "Untitled.md" }));
    await expect(settled).resolves.toBe(true);
    expect(recovered()).toEqual([{ path: "Untitled.md", text: "Day one\n" }]);
  });
});
