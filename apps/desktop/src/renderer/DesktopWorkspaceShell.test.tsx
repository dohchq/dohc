// @vitest-environment jsdom
import { editorTabTestId } from "../testPins";
import { ObserverStub } from "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { EngineYDocSaveStateEvent, SitePackageInfo } from "../ipc/bridgeContract";
import { type Workspace } from "./DesktopWorkspaceShell";
import { WORKSPACE_ACTIVITY_REFRESH_DELAY_MS } from "./workspaceActivityCoalescer";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "./pendingEditorDrafts";
import { loadStoredDrafts } from "./orphanedDraftStorage";
import { deferred } from "../testing/deferred";
import {
  CollectionFieldWriteHost,
  collectionWriteFailures,
  resetCollectionFieldWritesForTests,
  retainedCollectionFieldWritePaths,
} from "./collections/recordFieldWrites";
import {
  DesktopWorkspaceShell,
  HOME_STATE,
  WORKSPACE,
  STORED_STATE,
  storedStateWithTabs,
  recordDocUpdate,
  makeBridge,
  renderShell,
  shellBootstrapProps,
  SHARE_VIEW,
  SYNC_STATUS,
  OTHER_WORKSPACE,
} from "./DesktopWorkspaceShell.testHarness";

import { CHATS_TAB_PATH } from "./workbench/workbenchState";
import { useWorkspaceListing } from "./shell/useWorkspaceListing";
vi.mock("./shell/useWorkspaceListing", { spy: true });

const LISBON = "---\ntitle: Lisbon\n---\n\nDay one\n";
function recovered() {
  return loadStoredDrafts(Date.now(), { bindHandles: false })
    .filter((draft) => draft.workspaceId === WORKSPACE.workspaceId)
    .map(({ path, text }) => ({ path, text }));
}

describe("global letter shortcut ownership", () => {
  function dispatchShortcut(
    key: string,
    init: KeyboardEventInit = {},
    target: Window | Element = window,
  ) {
    const event = new KeyboardEvent("keydown", {
      key,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    fireEvent(target, event);
    return event;
  }

  it("leaves editor Ctrl+B with the editor", async () => {
    renderShell(makeBridge(Promise.resolve(STORED_STATE)));
    await screen.findByTestId("side-panel");
    const editor = document.createElement("textarea");
    screen.getByTestId("workspace-shell").append(editor);
    editor.addEventListener("keydown", (event) => event.preventDefault(), {
      once: true,
    });

    dispatchShortcut("b", {}, editor);

    expect(screen.getByTestId("side-panel")).toBeTruthy();
    dispatchShortcut("b", {}, editor);
    await waitFor(() => expect(screen.queryByTestId("side-panel")).toBeNull());
    editor.remove();
  });
});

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

  it("names a new record's file from its name, made safe and unique, and opens no tab for it", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const files: Array<{ path: string; kind: "file" }> = [];
    bridge.listWorkspaceFiles = vi.fn(async () => ({
      visibility: { status: "ready" as const, rules: [] },
      files: [...files],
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
        fields: [
          { name: "title", type: "text" },
          { name: "notes", type: "text" },
        ],
        views: [],
      },
    });
    bridge.createCollectionRecord.mockImplementation(async (payload) => {
      files.push({ path: `${payload.collectionPath}/${payload.name}.md`, kind: "file" });
      return {
        path: `${payload.collectionPath}/${payload.name}.md`,
        recordId: "rec_abcdefghijklmnopqrstuvwxyz",
      };
    });
    renderShell(bridge);
    const row = await waitFor(() => {
      const row = screen
        .getAllByTestId("tree-row")
        .find((entry) => entry.dataset.path === "tasks" && entry.dataset.collection === "true");
      expect(row).toBeTruthy();
      return row!;
    });
    fireEvent.click(row);
    const editor = () => document.querySelector<HTMLInputElement>("[data-cell-editor] input");
    const saveRow = async (title: string | null, notes?: string) => {
      fireEvent.click(
        await screen.findByTestId("collection-new-record", undefined, { timeout: 15_000 }),
      );
      await waitFor(() => expect(editor()).not.toBeNull());
      if (title !== null) fireEvent.change(editor()!, { target: { value: title } });
      if (notes === undefined) return fireEvent.keyDown(editor()!, { key: "Enter" });
      fireEvent.keyDown(editor()!, { key: "Tab" });
      fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
      fireEvent.change(editor()!, { target: { value: notes } });
      fireEvent.keyDown(editor()!, { key: "Enter" });
    };

    await saveRow("Plan: Q4/Launch");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(1));
    expect(bridge.createCollectionRecord.mock.calls[0]![0]).toMatchObject({
      collectionPath: "tasks",
      name: "Plan Q4 Launch",
    });
    // The listing has the first file by now, so the same name takes the next number.
    await waitFor(() => expect(bridge.listWorkspaceFiles.mock.results.length).toBeGreaterThan(1));
    await waitFor(() => expect(files).toHaveLength(1));
    await saveRow("Plan: Q4/Launch");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2));
    expect(bridge.createCollectionRecord.mock.calls[1]![0].name).toBe("Plan Q4 Launch 2");
    await saveRow(null, "Remember the milk");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(3));
    expect(bridge.createCollectionRecord.mock.calls[2]![0].name).toBe("Untitled");
    for (const name of ["Plan Q4 Launch", "Plan Q4 Launch 2", "Untitled"])
      expect(screen.queryByTestId(editorTabTestId(`tasks/${name}.md`))).toBeNull();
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
        key={OTHER_WORKSPACE.workspaceId}
        workspace={OTHER_WORKSPACE}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />
    </>
  );

  it("keeps the name of a record that exists in part, and of one just made, from the next rows until the listing shows its file", async () => {
    resetCollectionFieldWritesForTests();
    const bridge = makeBridge(Promise.resolve(null));
    bridge.createCollectionRecord
      .mockResolvedValueOnce({
        kind: "partial",
        created: ["tasks/Milk.md"],
        failedStage: "index",
        reason: "index unavailable",
        retry: {
          mode: "resume",
          recordId: "rec_abcdefghijklmnopqrstuvwxyz",
          instruction: "Try again to finish this record.",
        },
      })
      .mockImplementation(async (payload) => ({
        path: `${payload.collectionPath}/${payload.name}.md`,
        recordId: "rec_bcdefghijklmnopqrstuvwxyza",
      }));
    const typeRow = await openTasksWithTitle(bridge, () => renderShell(bridge));
    await typeRow("Milk", "Enter");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(1));
    await screen.findByText(/dohc created the record file but could not finish the record/);
    await typeRow("Milk", "Enter");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2));
    expect(bridge.createCollectionRecord.mock.calls[1]![0].name).toBe("Milk 2");
    await waitFor(() =>
      expect(retainedCollectionFieldWritePaths(WORKSPACE.workspaceId)).toContain("tasks/Milk 2.md"),
    );
    await typeRow("Milk", "Enter");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(3));
    expect(bridge.createCollectionRecord.mock.calls[2]![0].name).toBe("Milk 3");
    resetCollectionFieldWritesForTests();
  });

  it("writes a new record's typed values, and reports the listing on its own, when the file listing fails after the record is made", async () => {
    resetCollectionFieldWritesForTests();
    const bridge = makeBridge(Promise.resolve(null));
    const typeRow = await openTasksWithTitle(bridge, () => renderShell(bridge));
    bridge.createCollectionRecord.mockImplementationOnce(async (payload) => {
      bridge.listWorkspaceFiles = vi.fn(async () => {
        throw new Error("The listing is not ready.");
      });
      return {
        path: `${payload.collectionPath}/${payload.name}.md`,
        recordId: "rec_abcdefghijklmnopqrstuvwxyz",
      };
    });
    await typeRow("Milk", "Enter");
    await waitFor(() =>
      expect(retainedCollectionFieldWritePaths(WORKSPACE.workspaceId)).toEqual(["tasks/Milk.md"]),
    );
    await waitFor(() =>
      expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
        "dohc could not refresh workspace files.",
      ),
    );
    expect(document.querySelector("[data-new-record-status]")).toBeNull();
    expect(screen.queryByText(/could not create this record/)).toBeNull();
    expect(bridge.createCollectionRecord).toHaveBeenCalledOnce();
    resetCollectionFieldWritesForTests();
  });

  it("gives two new rows named alike and saved back to back a file each, and writes each row's title to its own file", async () => {
    resetCollectionFieldWritesForTests();
    const bridge = makeBridge(Promise.resolve(null));
    const answers = [
      deferred<Awaited<ReturnType<typeof bridge.createCollectionRecord>>>(),
      deferred<Awaited<ReturnType<typeof bridge.createCollectionRecord>>>(),
    ];
    bridge.createCollectionRecord
      .mockImplementationOnce(() => answers[0]!.promise)
      .mockImplementationOnce(() => answers[1]!.promise);
    const typeRow = await openTasksWithTitle(bridge, () => renderShell(bridge));
    await typeRow("Acme", "Enter");
    const editor = document.querySelector<HTMLInputElement>("[data-cell-editor] input")!;
    fireEvent.change(editor, { target: { value: "acme" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2));
    // Both creations are out. The first holds its file's name until it ends, so the second took the next one.
    expect(bridge.createCollectionRecord.mock.calls.map(([payload]) => payload.name)).toEqual([
      "Acme",
      "acme 2",
    ]);
    await act(async () =>
      answers[1]!.resolve({ path: "tasks/acme 2.md", recordId: "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb" }),
    );
    await act(async () =>
      answers[0]!.resolve({ path: "tasks/Acme.md", recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    await waitFor(() =>
      expect([...retainedCollectionFieldWritePaths(WORKSPACE.workspaceId)].sort()).toEqual([
        "tasks/Acme.md",
        "tasks/acme 2.md",
      ]),
    );
    expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/could not create this record/)).toBeNull();
    resetCollectionFieldWritesForTests();
  });

  it("keeps a creation that stopped part way as that record's when its resume fails: the notice keeps the same resume, and nothing makes a second file", async () => {
    resetCollectionFieldWritesForTests();
    const bridge = makeBridge(Promise.resolve(null));
    const recordId = "rec_abcdefghijklmnopqrstuvwxyz";
    bridge.createCollectionRecord
      .mockResolvedValueOnce({
        kind: "partial",
        created: ["tasks/Milk.md"],
        failedStage: "index",
        reason: "index unavailable",
        retry: { mode: "resume", recordId, instruction: "Try again to finish this record." },
      })
      .mockRejectedValueOnce(new Error("tasks/Milk.md already exists. Choose another record name."))
      .mockRejectedValueOnce(
        new Error("The shared file session changed. Open the Collection again."),
      );
    const typeRow = await openTasksWithTitle(bridge, () => renderShell(bridge));
    await typeRow("Milk", "Enter");
    const notice = () => screen.getByTestId("workspace-shell-error");
    await waitFor(() =>
      expect(notice().textContent).toContain(
        "dohc created the record file but could not finish the record.",
      ),
    );
    expect(notice().textContent).toContain("You typed: title: Milk");
    expect(document.querySelector("[data-new-record-status]")).toBeNull();
    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(notice().textContent).toContain("already exists"));
    expect(notice().textContent).toContain(
      "dohc created the record file but could not finish the record.",
    );
    expect(notice().textContent).not.toContain("could not create this record");
    expect(notice().textContent).toContain("You typed: title: Milk");
    fireEvent.keyDown(document.querySelector<HTMLInputElement>("[data-cell-editor] input")!, {
      key: "Enter",
    });
    expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(notice().textContent).toContain("The shared file session changed."));
    expect(
      bridge.createCollectionRecord.mock.calls
        .slice(1)
        .map(([payload]) => [payload.name, payload.recordId]),
    ).toEqual([
      ["Milk", recordId],
      ["Milk", recordId],
    ]);
    resetCollectionFieldWritesForTests();
  });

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

  it("still writes the typed values of a record made as the window switched workspaces, for its own workspace", async () => {
    resetCollectionFieldWritesForTests();
    const bridge = makeBridge(Promise.resolve(null));
    const pending = deferred<Awaited<ReturnType<typeof bridge.createCollectionRecord>>>();
    bridge.createCollectionRecord.mockImplementationOnce(() => pending.promise);
    let view!: ReturnType<typeof renderShell>;
    const typeRow = await openTasksWithTitle(bridge, () => {
      view = renderShell(bridge, WORKSPACE, [WORKSPACE, OTHER_WORKSPACE]);
    });
    await typeRow("Milk", "Enter");
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledOnce());
    view.rerender(
      <>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          workspace={OTHER_WORKSPACE}
          workspaces={[WORKSPACE, OTHER_WORKSPACE]}
          {...shellBootstrapProps(bridge)}
          onSwitchWorkspace={() => {}}
        />
      </>,
    );
    await act(async () =>
      pending.resolve({ path: "tasks/Milk.md", recordId: "rec_abcdefghijklmnopqrstuvwxyz" }),
    );
    await waitFor(() =>
      expect(retainedCollectionFieldWritePaths(WORKSPACE.workspaceId)).toEqual(["tasks/Milk.md"]),
    );
    expect(retainedCollectionFieldWritePaths(OTHER_WORKSPACE.workspaceId)).toEqual([]);
    expect(screen.queryByTestId(editorTabTestId("tasks/Milk.md"))).toBeNull();
    expect(document.querySelector("[data-new-record]")).toBeNull();
    resetCollectionFieldWritesForTests();
  });

  it.each([
    ["was still being typed", false],
    ["was being created, and main refused it", true],
  ] as const)(
    "keeps a new row that %s when the window switched workspaces, in the list of unsaved changes of its own workspace",
    async (_when, sending) => {
      resetCollectionFieldWritesForTests();
      const bridge = makeBridge(Promise.resolve(null));
      const pending = deferred<Awaited<ReturnType<typeof bridge.createCollectionRecord>>>();
      bridge.createCollectionRecord.mockImplementation(() => pending.promise);
      let view!: ReturnType<typeof renderShell>;
      const typeRow = await openTasksWithTitle(bridge, () => {
        view = renderShell(bridge, WORKSPACE, [WORKSPACE, OTHER_WORKSPACE]);
      });
      await typeRow("Milk", sending ? "Enter" : null);
      if (sending)
        await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledOnce());
      // The root mounts a new shell for the workspace switched to.
      view.rerender(otherWorkspaceShell(bridge));
      if (sending)
        await act(async () =>
          pending.reject(
            new Error("Record creation stopped because this window changed workspaces."),
          ),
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
      const kept = await screen.findByTestId("collection-write-failure");
      expect(kept.textContent).toContain("New record in tasks");
      expect(kept.textContent).toContain("dohc did not create this record.");
      expect(
        within(kept).getByLabelText<HTMLTextAreaElement>("Unsaved Collection value").value,
      ).toContain('"title": "Milk"');
      expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(sending ? 1 : 0);
      expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
      resetCollectionFieldWritesForTests();
    },
  );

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
    await user.type(await screen.findByTestId("search-input"), "apples");

    const error = await screen.findByTestId("workspace-shell-error");
    expect(error.textContent).toContain(
      "dohc could not search this workspace. Workspace root vanished.",
    );
    expect(screen.queryByTestId("search-summary")).toBeNull();
    expect(screen.queryByTestId("search-empty-state")).toBeNull();

    await user.click(screen.getByTestId("workspace-shell-error-retry"));

    expect(bridge.searchWorkspace).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    expect(screen.getByTestId("search-spinner")).toBeTruthy();
  });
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

  it("closes a new page whose file is being created, and keeps what was typed", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const created = deferred<{ path: string }>();
    bridge.createWorkspaceFile.mockImplementationOnce(() => created.promise);
    const user = userEvent.setup();
    renderShell(bridge);

    await screen.findAllByTestId("tree-row");
    await user.click(
      within(screen.getByTestId("explorer-files-header")).getByLabelText("New page"),
    );
    await user.keyboard("Lisbon{Enter}Day one");
    await user.click(screen.getAllByLabelText("Close Lisbon")[0]!);
    await act(async () => created.resolve({ path: "Lisbon.md" }));

    await waitFor(() => expect(screen.queryByRole("tab", { name: /Lisbon/ })).toBeNull());
    expect(screen.queryByTestId("new-page")).toBeNull();
    expect(recovered()).toEqual([{ path: "Lisbon.md", text: LISBON }]);
  });

  it("reopens a typed page closed before its file existed as the file it became", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.createWorkspaceFile.mockImplementationOnce(async ({ relativePath }) => {
      bridge.listWorkspaceFiles.mockResolvedValue({
        visibility: { status: "ready", rules: [] },
        files: [{ path: relativePath, kind: "file" }],
        folders: [],
      });
      return { path: relativePath };
    });
    const user = userEvent.setup();
    renderShell(bridge);

    await screen.findAllByTestId("tree-row");
    await user.click(
      within(screen.getByTestId("explorer-files-header")).getByLabelText("New page"),
    );
    await user.keyboard("Lisbon");
    await user.click(screen.getAllByLabelText("Close Lisbon")[0]!);
    await waitFor(() => expect(screen.queryByRole("tab", { name: /Lisbon/ })).toBeNull());
    expect(bridge.createWorkspaceFile).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "Lisbon.md" }),
    );

    fireEvent.keyDown(window, { key: "T", ctrlKey: true, shiftKey: true });
    expect(await screen.findByTestId(editorTabTestId("Lisbon.md"))).toBeTruthy();
    expect(screen.queryByTestId("new-page")).toBeNull();
  });
});

describe("settings entry points", () => {
  it("reports a save that fails after settings closed in the workspace open by then", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const save = deferred<Awaited<ReturnType<typeof bridge.setUserSettings>>>();
    bridge.setUserSettings.mockImplementationOnce(() => save.promise);
    const user = userEvent.setup();
    const view = renderShell(bridge, WORKSPACE, [WORKSPACE, OTHER_WORKSPACE]);

    await user.click(await screen.findByTestId("activity-settings"));
    await user.type(await screen.findByTestId("general-preferred-name-input"), "Sam");
    await user.click(document.querySelector<HTMLElement>('[data-dohc-modal="true"]')!);
    await waitFor(() => expect(screen.queryByTestId("settings-dialog")).toBeNull());
    const change = bridge.setUserSettings.mock.lastCall![0];
    // The root mounts a new shell for the workspace switched to.
    view.rerender(
      <>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          key={OTHER_WORKSPACE.workspaceId}
          workspace={OTHER_WORKSPACE}
          workspaces={[WORKSPACE, OTHER_WORKSPACE]}
          {...shellBootstrapProps(bridge)}
          onSwitchWorkspace={() => {}}
        />
      </>,
    );
    await screen.findByTestId("activity-settings");
    await act(async () => save.reject(new Error("The settings file is read-only.")));

    const toast = await screen.findByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("The settings file is read-only.");
    bridge.setUserSettings.mockClear();
    await user.click(within(toast).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridge.setUserSettings).toHaveBeenCalledExactlyOnceWith(change));
  });
});

const SITE: SitePackageInfo = {
  root: "app",
  title: "App",
  kind: "static",
  confidence: "high",
  entryPath: "app/index.html",
  configPath: null,
  packagePath: null,
  packageManager: null,
  scripts: {},
  configuredScripts: {},
  configuredPreviewMode: null,
  configuredBuildOutput: null,
  buildOutputs: [],
  sourceFiles: ["app/index.html"],
  shareManifest: { ok: false, reason: "no-runnable-artifact" },
  diagnostics: [],
  authority: { kind: "workspace" },
};

describe("workspace tree apps", () => {
  it("shows a listed app as an App folder without spilling its files to root", async () => {
    const bridge = makeBridge(Promise.resolve(HOME_STATE));
    bridge.listSites.mockResolvedValue({ sites: [{ ...SITE, root: "trip", title: "Trip" }] });
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready", rules: [] },
      files: [
        { path: "notes.md", kind: "file" },
        { path: "trip/README.md", kind: "file" },
        { path: "trip/index.html", kind: "file" },
      ],
      folders: ["trip"],
    });
    renderShell(bridge);

    const tree = await screen.findByRole("tree");
    // Listed app lives in Apps and its folder stays visible in Files without spilling its children to root.
    await waitFor(() =>
      expect(
        screen.getAllByTestId("sidebar-app-row").some((row) => row.dataset.appRoot === "trip"),
      ).toBe(true),
    );
    expect(tree.querySelector('[data-path="notes.md"]')).not.toBeNull();
    await waitFor(() =>
      expect(tree.querySelector('[data-path="trip"][data-app="true"]')).not.toBeNull(),
    );
    expect(tree.querySelector('[data-path="trip/README.md"]')).toBeNull();
  });

  it("surfaces custom App emoji icon on its EditorTab and summary on the sidebar App card", async () => {
    const user = userEvent.setup();
    const bridge = makeBridge(Promise.resolve(HOME_STATE));
    const tripSite = {
      ...SITE,
      root: "trip",
      title: "Trip planner",
      icon: "✈️",
      summary: "Day-by-day stops and bookings",
    };
    bridge.listSites.mockResolvedValue({ sites: [tripSite] });
    Object.assign(bridge, {
      getSitePackage: vi.fn(async () => tripSite),
      stopSitePreview: vi.fn(async () => undefined),
      onLocalAppsChanged: vi.fn(() => () => undefined),
      onSitePreviewReplaced: vi.fn(() => () => undefined),
    });
    bridge.listWorkspaceFiles.mockResolvedValue({
      visibility: { status: "ready", rules: [] },
      files: [
        { path: "trip/index.html", kind: "file" },
        { path: "trip/dohc.json", kind: "file" },
      ],
      folders: ["trip"],
    });
    renderShell(bridge);

    const appRow = await waitFor(() =>
      screen.getAllByTestId("sidebar-app-row").find((row) => row.dataset.appRoot === "trip"),
    );
    expect(appRow!.textContent).toContain("✈️");
    expect(appRow!.textContent).toContain("Day-by-day stops and bookings");

    await user.click(appRow!);
    const tab = await screen.findByRole("tab", { name: /Trip planner/ });
    expect(tab.textContent).toContain("✈️");
  });
});

describe("workbench render cost", () => {
  it.each(["policy path", "path-less batch"])(
    "withholds visibility through a %s refresh and rejects a pre-event answer",
    async (mode) => {
      const bridge = makeBridge(Promise.resolve(null));
      renderShell(bridge);
      const visibility = () =>
        vi.mocked(useWorkspaceListing).mock.results.at(-1)!.value.visibility.status;
      await waitFor(() => expect(visibility()).toBe("ready"));
      await waitFor(() => expect(bridge.workspaceActivitySubscriberCount()).toBe(2));
      const old = deferred<Awaited<ReturnType<typeof bridge.listWorkspaceFiles>>>();
      const fresh = deferred<Awaited<ReturnType<typeof bridge.listWorkspaceFiles>>>();
      const initial = await bridge.listWorkspaceFiles({ workspaceId: WORKSPACE.workspaceId });
      bridge.listWorkspaceFiles.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
      vi.useFakeTimers();
      try {
        act(() =>
          bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId, paths: ["notes.md"] }),
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(WORKSPACE_ACTIVITY_REFRESH_DELAY_MS);
        });
        act(() =>
          bridge.emitWorkspaceActivity({
            workspaceId: WORKSPACE.workspaceId,
            ...(mode === "policy path"
              ? { paths: [".dohc/visibility.toml"], pathSetChanged: false }
              : {}),
          }),
        );
        expect(visibility()).toBe("unavailable");
        await act(async () => {
          old.resolve(initial);
        });
        expect(visibility()).toBe("unavailable");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(WORKSPACE_ACTIVITY_REFRESH_DELAY_MS);
        });
        await act(async () => {
          fresh.resolve(initial);
        });
        expect(visibility()).toBe("ready");
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("a chat page archive refused for live editing", () => {
  const PAGE = "Bookmarks/Chats/Team-update--thread-team.md";
  const TITLE = `dohc can't archive "${PAGE}" while it has live editing on`;
  const bookmark = {
    bookmarkId: "bookmark-team",
    targetKind: "thread" as const,
    targetId: "thread-team",
    threadId: "thread-team",
    mode: "live" as const,
    destinationPath: PAGE,
    state: "active" as const,
    projectionState: "ready" as const,
    generation: 1,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  function chatsBridge() {
    const bridge = Object.assign(
      makeBridge(Promise.resolve(storedStateWithTabs([CHATS_TAB_PATH]))),
      {
        listChatChannels: vi.fn(async () => ({
          channels: [
            {
              id: "channel-team",
              name: "team",
              slug: "team",
              kind: "channel" as const,
              createdAtMs: 1,
              updatedAtMs: 1,
              threadCount: 1,
              unreadCount: 0,
              wireId: "channel-team",
            },
          ],
          fileThreads: [],
        })),
        listChatChannelShares: vi.fn(async () => ({
          joined: [{ channelWireId: "channel-team", joined: null }],
          sessionKey: "session-a",
          relay: { state: "answered" as const, granted: [], received: [], removed: [] },
        })),
        listChannelThreads: vi.fn(async () => ({
          threads: [
            {
              id: "thread-team",
              title: "Team update",
              createdAtMs: 1,
              updatedAtMs: 1,
              channelId: "channel-team",
              messageCount: 1,
              lastReadSequence: 1,
              unreadCount: 0,
              openingMessage: {
                presentation: { group: "fixture", hue: null, self: false },
                id: "message-team",
                authorKind: "human" as const,
                authorDisplayName: "Alice",
                bodySnippet: "A settled update",
                createdAtMs: 1,
                reactions: [],
              },
            },
          ],
          viewerAuthorId: "you",
        })),
        listChatBookmarks: vi.fn(async () => ({ bookmarks: [bookmark] })),
        archiveChatBookmark: vi.fn(async (_input: { workspaceId: string; bookmarkId: string }) => ({
          bookmark: { ...bookmark, state: "archived" as const },
        })),
      },
    );
    bridge.archiveChatBookmark.mockRejectedValueOnce(
      Object.assign(
        new Error(
          [
            TITLE,
            "In Live documents, stop live editing for this page, then archive it again.",
          ].join(String.fromCharCode(10)),
        ),
        { name: "LivePageOwnedError" },
      ),
    );
    bridge.listOwnerLiveDocuments = vi.fn(async () => ({
      nextCursor: null,
      documents: [
        { path: "other.md", objectId: "object-other", status: "ready" as const, canResume: false },
        { path: PAGE, objectId: "object-page", status: "ready" as const, canResume: false },
      ],
    }));
    return bridge;
  }
  async function refuse(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByTestId("chats-channel"));
    const saved = await screen.findByTestId("chats-post-bookmark");
    await waitFor(() => expect(saved.getAttribute("aria-pressed")).toBe("true"));
    await user.click(saved);
    const toast = await screen.findByTestId("workspace-shell-error");
    expect(within(toast).getByText(TITLE)).toBeTruthy();
    expect(within(toast).getByRole("button", { name: "Try again" })).toBeTruthy();
    return { saved, toast };
  }
  async function expectNoRefusal(user: ReturnType<typeof userEvent.setup>) {
    await waitFor(() => expect(screen.queryByTestId("workspace-shell-error")).toBeNull());
    await user.click(screen.getByTestId("notice-center-toggle"));
    expect(within(await screen.findByTestId("notice-center")).queryByText(TITLE)).toBeNull();
  }

  it("opens Live documents at the page's row, and Try again after closing it archives the page and clears the notice", async () => {
    const user = userEvent.setup();
    const bridge = chatsBridge();
    renderShell(bridge);
    const { toast } = await refuse(user);
    await user.click(within(toast).getByRole("button", { name: "Open Live documents" }));
    const dialog = await screen.findByTestId("live-documents-dialog");
    await within(dialog).findByRole("button", { name: `Stop live editing for ${PAGE}` });
    expect(
      within(dialog).getByTestId(`live-document-row-${PAGE}`).getAttribute("aria-current"),
    ).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("live-documents-dialog")).toBeNull());
    await user.click(
      within(await screen.findByTestId("workspace-shell-error")).getByRole("button", {
        name: "Try again",
      }),
    );
    await waitFor(() => expect(bridge.archiveChatBookmark).toHaveBeenCalledTimes(2));
    await expectNoRefusal(user);
  });
});

describe("sidebar Chats unread badge", () => {
  it("numbers agent chat unreads, shows a dot for Group activity alone, ignores archived chats and file saves, and updates on activity", async () => {
    let unread: Array<{
      channelId: string;
      kind: "channel" | "agent";
      agentId?: string;
      unreadCount: number;
    }> = [
      { channelId: "general", kind: "channel", unreadCount: 2 },
      { channelId: "archived-group", kind: "channel", unreadCount: 5 },
      { channelId: "agent-nova", kind: "agent", agentId: "nova", unreadCount: 1 },
    ];
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listChatUnread = vi.fn(async () => ({ chats: unread }));
    const base = shellBootstrapProps(bridge);
    const settings = {
      ...base.userSettings.settings,
      agents: {
        nova: {
          name: "Nova",
          hue: "olive" as const,
          enabled: true,
          changesFiles: true,
          timeoutMinutes: 10,
        },
      },
      sidebar: {
        ...base.userSettings.settings.sidebar,
        archivedChats: { [WORKSPACE.workspaceId]: ["archived-group"] },
      },
    };
    vi.stubGlobal("dohcDesktop", bridge);
    render(
      <>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          workspace={WORKSPACE}
          workspaces={[WORKSPACE]}
          {...base}
          userSettings={{ ...base.userSettings, settings }}
          onSwitchWorkspace={() => {}}
        />
      </>,
    );

    await waitFor(() => expect(screen.getByTestId("activity-chats-count").textContent).toBe("1"));
    fireEvent.click(screen.getByTestId("activity-chats"));
    await waitFor(() => expect(screen.getByTestId("explorer-chat-unread").textContent).toBe("1"));
    const initialRows = screen.getAllByTestId("explorer-chat-row");
    expect(initialRows.some((row) => row.textContent?.includes("Nova"))).toBe(true);
    expect(initialRows.some((row) => row.textContent?.includes("archived-group"))).toBe(false);

    const callsBeforeSave = bridge.listChatUnread.mock.calls.length;
    await act(async () => {
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId, paths: ["notes.md"] });
      // Synced-workspace file saves also emit a pathless sync-status event without chatChanged.
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId });
    });
    expect(bridge.listChatUnread).toHaveBeenCalledTimes(callsBeforeSave);

    unread = [{ channelId: "general", kind: "channel", unreadCount: 12 }];
    await act(async () =>
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId, chatChanged: true }),
    );
    await waitFor(() => expect(screen.queryByTestId("activity-chats-count")).toBeNull());
    expect(screen.getByTestId("activity-chats-dot")).toBeTruthy();
    expect(screen.queryByTestId("explorer-chat-unread")).toBeNull();
    expect(
      within(screen.getByTestId("explorer-chat-row")).getByRole("img", { name: "Unread" }),
    ).toBeTruthy();

    unread = [
      { channelId: "general", kind: "channel", unreadCount: 12 },
      { channelId: "agent-nova", kind: "agent", agentId: "nova", unreadCount: 14 },
    ];
    await act(async () =>
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId, chatChanged: true }),
    );
    await waitFor(() => expect(screen.getByTestId("activity-chats-count").textContent).toBe("9+"));
    expect(screen.getByTestId("explorer-chat-unread").textContent).toBe("14");

    unread = [];
    await act(async () =>
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId, chatChanged: true }),
    );
    await waitFor(() => expect(screen.queryByTestId("explorer-chat-row")).toBeNull());
    expect(screen.queryByTestId("activity-chats-count")).toBeNull();
    expect(screen.queryByTestId("activity-chats-dot")).toBeNull();
    expect(screen.queryByTestId("explorer-chat-unread")).toBeNull();
  });

  it("adds direct messages from people who aren't blocked to the number, with or without workspace unread", async () => {
    let chats: Array<{ channelId: string; kind: "agent"; agentId: string; unreadCount: number }> = [
      { channelId: "agent-nova", kind: "agent", agentId: "nova", unreadCount: 1 },
    ];
    const conversation = (id: string, unread: number, blocked: boolean) => ({
      conversationId: id,
      person: { personId: id, name: id, blocked },
      last: {
        seq: 3,
        messageId: `m-${id}`,
        authorId: id,
        authorName: id,
        body: "hi",
        createdAtMs: 1,
      },
      unread,
    });
    let conversations = [conversation("bea", 2, false), conversation("cy", 4, true)];
    let directChanged = () => {};
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listChatUnread = vi.fn(async () => ({ chats }));
    bridge.directConversations = vi.fn(async () => ({
      available: true as const,
      viewerId: "ana",
      scope: "a".repeat(64),
      conversations,
    })) as never;
    bridge.onDirectChanged = vi.fn((callback: () => void) => {
      directChanged = callback;
      return () => {};
    }) as never;
    vi.stubGlobal("dohcDesktop", bridge);
    const base = shellBootstrapProps(bridge);
    const nova = {
      name: "Nova",
      hue: "olive" as const,
      enabled: true,
      changesFiles: true,
      timeoutMinutes: 10,
    };
    render(
      <>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          workspace={WORKSPACE}
          workspaces={[WORKSPACE]}
          {...base}
          userSettings={{
            ...base.userSettings,
            settings: { ...base.userSettings.settings, agents: { nova } },
          }}
          onSwitchWorkspace={() => {}}
        />
      </>,
    );

    await waitFor(() => expect(screen.getByTestId("activity-chats-count").textContent).toBe("3"));
    fireEvent.click(screen.getByTestId("activity-chats"));
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("explorer-chat-unread")
          .map((pill) => pill.textContent)
          .sort(),
      ).toEqual(["1", "2"]),
    );

    chats = [];
    await act(async () =>
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId, chatChanged: true }),
    );
    await waitFor(() => expect(screen.getByTestId("activity-chats-count").textContent).toBe("2"));
    expect(screen.getAllByTestId("explorer-chat-unread").map((pill) => pill.textContent)).toEqual([
      "2",
    ]);

    conversations = [conversation("bea", 0, false), conversation("cy", 4, true)];
    await act(async () => directChanged());
    await waitFor(() => expect(screen.queryByTestId("activity-chats-count")).toBeNull());
    expect(screen.queryByTestId("explorer-chat-unread")).toBeNull();
  });

  it("hides the Chats section and stops reading when the workspace cannot serve chats", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const unavailable = {
      ...SYNC_STATUS,
      historyRecordingUnavailable: true,
    };
    bridge.openWorkspace = vi.fn(async () => unavailable);
    bridge.getSyncStatus = vi.fn(async () => unavailable);
    bridge.listChatUnread = vi.fn(async () => ({
      chats: [{ channelId: "general", kind: "channel" as const, unreadCount: 4 }],
    }));
    renderShell(bridge);

    await screen.findByTestId("side-panel");
    await waitFor(() => expect(bridge.openWorkspace).toHaveBeenCalled());
    await act(async () => {});
    expect(bridge.listChatUnread).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("activity-chats"));
    expect(screen.getByTestId("chats-off")).toBeTruthy();
    expect(screen.queryByTestId("explorer-chat-unread")).toBeNull();
  });
});

describe("after an outage", () => {
  it("takes back a failed read of the people you message once the list reads, after Chats is left", async () => {
    const UNREACHABLE = "dohc could not reach your server.";
    let fail = true;
    let directChanged = () => {};
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([CHATS_TAB_PATH])));
    bridge.directConversations = vi.fn(async () => {
      if (fail)
        throw new Error(
          `Error invoking remote method 'desktop:direct-conversations': DirectMessageError [direct-retry]: ${UNREACHABLE} Check your connection.`,
        );
      return {
        available: true as const,
        viewerId: "ana",
        scope: "a".repeat(64),
        conversations: [],
      };
    }) as never;
    bridge.onDirectChanged = vi.fn((callback: () => void) => {
      directChanged = callback;
      return () => {};
    }) as never;
    renderShell(bridge);
    await waitFor(() =>
      expect(screen.getByTestId("workspace-shell-error").textContent).toContain(UNREACHABLE),
    );

    await userEvent.click(screen.getByRole("button", { name: "Close Chats" }));
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(UNREACHABLE);
    fail = false;
    await act(async () => directChanged());
    await waitFor(() => expect(screen.queryByText(new RegExp(UNREACHABLE))).toBeNull());
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(
      within(await screen.findByTestId("notice-center")).queryByText(new RegExp(UNREACHABLE)),
    ).toBeNull();
  });

  it("has an open Sharing that may be out of date check again once, when a sync pass works after failing", async () => {
    let status: typeof SYNC_STATUS = { ...SYNC_STATUS, lastSyncedAtMs: 1_000 };
    const bridge = makeBridge(
      Promise.resolve({
        ...storedStateWithTabs([]),
        activeView: "sharing" as const,
        sidebarVisible: true,
      }),
    );
    const requestAccessRefresh = vi.fn(
      async (_input: { reason: string; wait?: true }) => undefined,
    );
    const listSharingAccess = vi.fn(async (input: { lane: "granted" | "received" }) => ({
      ref: null,
      rows: [],
      visibility: "visible",
      unknownReason: null,
      coverage: {
        kind: input.lane === "granted" ? "granted" : "received-account",
        complete: true,
        observation: "interval",
      },
      checkedAtMs: 0,
      freshness: "stale",
      nextCursor: null,
    }));
    Object.assign(bridge, { listSharingAccess, requestAccessRefresh });
    const getSyncStatus = vi.fn(async () => status);
    bridge.getSyncStatus = getSyncStatus;
    renderShell(bridge);
    await screen.findByTestId("sharing-view");
    const show = async (next: typeof SYNC_STATUS) => {
      status = next;
      const reads = getSyncStatus.mock.results.length;
      act(() => bridge.emitWorkspaceActivity());
      await waitFor(() => expect(getSyncStatus.mock.results.length).toBeGreaterThan(reads));
      await act(async () => {
        await getSyncStatus.mock.results.at(-1)!.value;
      });
    };
    const asked = () =>
      requestAccessRefresh.mock.calls.filter(
        ([input]) => input.reason === "sharing-open" && !input.wait,
      ).length;
    await show(status);
    const before = asked();

    // The outage: failing passes ask nothing.
    const failure = { cause: "server-unreachable" as const, detail: "x", sinceMs: 1, attempts: 1 };
    await show({ ...status, state: "sync-failed", syncFailure: failure });
    await show({ ...status, state: "sync-failed", syncFailure: { ...failure, attempts: 2 } });
    expect(asked()).toBe(before);
    // A sync that stopped clears the failure with no pass, whatever state it shows,
    // and one turned off has no pass to show.
    await show({ ...SYNC_STATUS, state: "conflict", lastSyncedAtMs: 1_000 });
    await show({ ...SYNC_STATUS, lastSyncedAtMs: null });
    expect(asked()).toBe(before);

    await show({ ...SYNC_STATUS, lastSyncedAtMs: 2_000 });
    await waitFor(() => expect(asked()).toBe(before + 1));
    await show({ ...SYNC_STATUS, lastSyncedAtMs: 3_000 });
    expect(asked()).toBe(before + 1);

    // A pass that works counts even when the clock was set back since the last one.
    await show({
      ...SYNC_STATUS,
      state: "sync-failed",
      lastSyncedAtMs: 3_000,
      syncFailure: failure,
    });
    await show({ ...SYNC_STATUS, lastSyncedAtMs: 2_500 });
    await waitFor(() => expect(asked()).toBe(before + 2));
  });
});
