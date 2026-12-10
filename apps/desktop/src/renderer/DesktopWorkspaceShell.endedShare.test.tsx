// @vitest-environment jsdom
import type { useShareDirectWrites } from "./shell/useShareDirectWrites";
import * as recordFieldWrites from "./collections/recordFieldWrites";
import { ObserverStub } from "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemo, useRef, useState } from "react";
import type { Workspace } from "./DesktopWorkspaceShell";
import { SHARE_EDITING_NOT_READY_MESSAGE } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { editorTabTestId } from "../testPins";

import { collectionTabPath } from "./workbench/workbenchState";
import { serializeCollectionSchema } from "./collections/schemaAuthoring";

import {
  DesktopWorkspaceShell,
  SHARE_VIEW,
  makeShareBridge,
  shellBootstrapProps,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";
const directWriteInput = vi.hoisted(() => ({
  current: null as Parameters<typeof useShareDirectWrites>[0] | null,
}));
vi.mock("./shell/useShareDirectWrites", async (importOriginal) => {
  const original = await importOriginal<typeof import("./shell/useShareDirectWrites")>();
  return {
    ...original,
    useShareDirectWrites: (input: Parameters<typeof useShareDirectWrites>[0]) => {
      directWriteInput.current = input;
      original.useShareDirectWrites(input);
    },
  };
});

const EDIT_SHARE: Workspace = {
  ...SHARE_VIEW,
  shareView: { ...SHARE_VIEW.shareView!, access: "edit" },
};
const ENDED_SHARE: Workspace = {
  ...EDIT_SHARE,
  shareView: { ...EDIT_SHARE.shareView!, ended: true },
};
const ENDED_SENTENCE =
  "This share was ended by granter@dohc.test. Your copy stays readable but will not update anymore.";

function collectionBridge() {
  const bridge = makeShareBridge(
    Promise.resolve(storedStateWithTabs([collectionTabPath("tasks")])),
  );
  bridge.listWorkspaceFiles.mockResolvedValue({
    visibility: { status: "ready" as const, rules: [] },
    files: [{ path: "tasks/retained.md", kind: "file" }],
    folders: ["tasks"],
  });
  bridge.listCollections.mockResolvedValue({
    collections: [{ path: "tasks", objectId: "schema", status: "valid", reasons: [] }],
    unclaimedDatasetFolders: [],
  });
  bridge.getCollection.mockResolvedValue({
    path: "tasks",
    objectId: "schema",
    status: "valid",
    reasons: [],
    recordCount: 1,
    schema: {
      name: "Tasks",
      description: null,
      fields: [
        { name: "Name", type: "text" },
        { name: "Finish", type: "button" },
      ],
      views: [],
    },
  });
  bridge.queryCollectionRecords.mockResolvedValue({
    collection: { path: "tasks", objectId: "schema", status: "valid", reasons: [] },
    records: [
      {
        id: "retained",
        path: "tasks/retained.md",
        conflicted: false,
        values: [
          {
            field: "Name",
            value: "Retained task",
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      },
    ],
    groups: null,
    nextCursor: null,
  });
  bridge.listAutomationButtons.mockResolvedValue({
    buttons: [
      {
        field: "Finish",
        table: null,
        state: { kind: "ready", automationId: "collection:tasks#finish" },
      },
    ],
  });
  // Keep the cached Edit permission after revocation. The shell must gate it
  // before another automation read has a chance to replace this result.
  bridge.listCollectionAutomations.mockResolvedValue({
    status: "shared",
    definitions: {
      contentHash: "a".repeat(64),
      canSwitch: true,
      sync: "accepted",
      file: {
        status: "read",
        entries: [
          {
            status: "valid",
            canSwitch: true,
            enabledInFile: true,
            automation: {
              id: "finish",
              name: "Finish task",
              enabled: true,
              if: null,
              when: { kind: "button", field: "Finish", table: null },
              do: [
                {
                  kind: "set",
                  values: [{ field: "Name", value: { kind: "literal", value: "Finished" } }],
                  records: null,
                  operation: null,
                },
              ],
            },
          },
        ],
      },
    },
  });
  return bridge;
}

function RegistryShell({
  bridge,
  workspace,
}: {
  bridge: ReturnType<typeof collectionBridge>;
  workspace: Workspace;
}) {
  const selection = useMemo(() => ({ workspace }), [workspace]);
  const current = useRef(selection);
  current.current = selection;
  const [registry, setRegistry] = useState<{
    selection: typeof selection;
    workspace: Workspace;
  } | null>(null);
  const bootstrap = useMemo(
    () =>
      shellBootstrapProps(bridge, (workspaces) => {
        if (current.current !== selection) return;
        const entry = workspaces.find((entry) => entry.workspaceId === workspace.workspaceId);
        if (entry) setRegistry({ selection, workspace: entry });
      }),
    [bridge, workspace, selection],
  );
  const shown = registry?.selection === selection ? registry.workspace : workspace;
  return (
    <DesktopWorkspaceShell
      workspace={shown}
      workspaces={[shown]}
      {...bootstrap}
      onSwitchWorkspace={() => undefined}
    />
  );
}

function shell(bridge: ReturnType<typeof collectionBridge>, workspace: Workspace) {
  return <RegistryShell bridge={bridge} workspace={workspace} />;
}

function focusAfterMinimum() {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
  fireEvent.focus(window);
}

function openCollectionActions() {
  if (!screen.queryByRole("menu", { name: "Collection actions" }))
    fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
}
function offersCollectionAction(testId: string): boolean {
  openCollectionActions();
  const offered = screen.queryByTestId(testId) !== null;
  fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
  return offered;
}
async function runCollectionAction(testId: string) {
  await screen.findByTestId("collection-new-record");
  openCollectionActions();
  fireEvent.click(screen.getByTestId(testId));
}

async function saveNewRow(name: string) {
  fireEvent.click(await screen.findByTestId("collection-new-record"));
  const input = document.querySelector<HTMLInputElement>("[data-cell-editor] input")!;
  fireEvent.change(input, { target: { value: name } });
  fireEvent.keyDown(input, { key: "Enter" });
}
async function noticeSays(text: string) {
  await waitFor(() =>
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(text),
  );
  expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
    "You typed: Name: Milk",
  );
  expect(document.querySelector("[data-new-record-status]")).toBeNull();
}
const PART_WAY = "dohc created the record file but could not finish the record.";

async function assertReadableAndReadOnly(bridge: ReturnType<typeof collectionBridge>) {
  await waitFor(() =>
    expect(screen.getByTestId("shared-view-banner").textContent).toContain(ENDED_SENTENCE),
  );
  expect(await screen.findByText("Retained task")).toBeTruthy();
  await waitFor(() =>
    expect(
      screen
        .getAllByTestId("tree-row")
        .find((row) => row.dataset.path === "tasks" && row.dataset.collection === "true"),
    ).toBeTruthy(),
  );
  expect(screen.queryByTestId("share-changes-send")).toBeNull();
  expect(screen.queryByTestId("shared-view-refresh")).toBeNull();
  expect(offersCollectionAction("collection-fields-button")).toBe(false);
  expect(screen.queryByTestId("collection-new-record")).toBeNull();
  expect(
    within(screen.getByTestId("collection-view-switcher"))
      .getByRole("button", { name: "Table" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.queryByRole("button", { name: "Add a view" })).toBeNull();
  expect(screen.queryByRole("button", { name: "View actions" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retained task" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Finish for Retained task" })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  const panel = screen.getByTestId("collection-automations-panel");
  expect(within(panel).getByText("Finish task")).toBeTruthy();
  expect(within(panel).queryByRole("switch")).toBeNull();
  expect(bridge.switchCollectionAutomation).not.toHaveBeenCalled();
  expect(bridge.createCollectionRecord).not.toHaveBeenCalled();
  expect(bridge.submitShareChanges).not.toHaveBeenCalled();
}

describe("ended Edit Collection shares", () => {
  const offsets = {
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
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 900 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [name, descriptor] of Object.entries(offsets)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    }
  });

  it("discovers an Edit-to-View downgrade and revocation on focus while the Collection stays open", async () => {
    const bridge = collectionBridge();
    bridge.checkSharedViewAccess.mockResolvedValue({ status: "current", access: "edit" });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      vi.stubGlobal("dohcDesktop", bridge);
      const view = render(shell(bridge, EDIT_SHARE));
      await screen.findByTestId("collection-new-record");
      await act(async () => undefined);
      const registryReads = bridge.getWorkspaceRegistry.mock.calls.length;
      bridge.refreshSharedView.mockResolvedValue({
        ok: true,
        probed: true,
        status: "unchanged",
        changedPaths: 0,
        excludedPaths: [],
        unjournalablePaths: [],
        refusedOps: 0,
        refusedDetail: null,
      });
      bridge.checkSharedViewAccess.mockResolvedValue({ status: "current", access: "view" });
      await act(async () => focusAfterMinimum());
      expect(bridge.getWorkspaceRegistry.mock.calls.length).toBe(registryReads + 1);
      expect(screen.queryByTestId("collection-new-record")).toBeNull();
      expect(offersCollectionAction("collection-fields-button")).toBe(false);
      expect(offersCollectionAction("collection-views-button")).toBe(false);
      expect(screen.queryByTestId("share-changes-send")).toBeNull();
      expect(screen.getByText("Retained task")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      await act(async () => focusAfterMinimum());
      expect(bridge.getWorkspaceRegistry.mock.calls.length).toBe(registryReads + 1);
      bridge.checkSharedViewAccess.mockResolvedValue({ status: "ended" });
      await act(async () => focusAfterMinimum());
      expect(bridge.getWorkspaceRegistry.mock.calls.length).toBe(registryReads + 2);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      await act(async () => focusAfterMinimum());
      expect(bridge.getWorkspaceRegistry.mock.calls.length).toBe(registryReads + 2);
      expect(screen.getByTestId("shared-view-banner").textContent).toContain(
        "This share was ended",
      );
      expect(bridge.refreshSharedView).toHaveBeenCalledTimes(4);
      expect(screen.getByText("Retained task")).toBeTruthy();
      expect(bridge.checkSharedViewAccess).toHaveBeenCalled();
      for (const [payload] of bridge.checkSharedViewAccess.mock.calls) {
        expect(payload).toEqual({ workspaceId: EDIT_SHARE.workspaceId });
      }
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a share at View because editing could not be turned on", () => {
    const rowSaying = (words: string) => {
      if (!screen.queryByTestId("notice-center"))
        fireEvent.click(screen.getByTestId("notice-center-toggle"));
      return [
        ...screen
          .getByTestId("notice-center")
          .querySelectorAll<HTMLElement>('[data-testid^="notice-"]'),
      ]
        .filter(
          (candidate) =>
            candidate.textContent!.includes(words) &&
            within(candidate).queryAllByRole("button", { name: "Try again" }).length === 1,
        )
        .sort((a, b) => a.textContent!.length - b.textContent!.length)[0]!;
    };
    const rowsSaying = (words: string) => {
      if (!screen.queryByTestId("notice-center"))
        fireEvent.click(screen.getByTestId("notice-center-toggle"));
      return screen.getByTestId("notice-center").textContent!.split(words).length - 1;
    };

    it("refuses a write with the same words, not with a request to ask for Edit access", async () => {
      const bridge = collectionBridge();
      const refusal = vi.spyOn(recordFieldWrites, "setCollectionFieldWriteAccess");
      bridge.checkSharedViewAccess.mockResolvedValue({ status: "current", access: "edit" });
      bridge.createCollectionRecord.mockResolvedValueOnce({
        kind: "partial",
        created: ["tasks/Untitled.md"],
        failedStage: "index",
        reason: "index unavailable",
        retry: {
          mode: "resume",
          recordId: "rec_abcdefghijklmnopqrstuvwxyz",
          instruction: "Try again to finish this record.",
        },
      });
      vi.stubGlobal("dohcDesktop", bridge);
      const view = render(shell(bridge, EDIT_SHARE));
      await saveNewRow("Milk");
      await noticeSays(PART_WAY);

      bridge.checkSharedViewAccess.mockResolvedValue({
        status: "current",
        access: "view",
        relayStatesMore: true,
      });
      view.rerender(
        shell(bridge, {
          ...EDIT_SHARE,
          shareView: { ...EDIT_SHARE.shareView!, access: "view", editingNotReady: true },
        }),
      );
      await waitFor(() => expect(screen.queryByTestId("collection-new-record")).toBeNull());
      expect(refusal).toHaveBeenLastCalledWith(
        EDIT_SHARE.workspaceId,
        SHARE_EDITING_NOT_READY_MESSAGE,
      );
      await act(async () => focusAfterMinimum());
      expect(refusal).toHaveBeenLastCalledWith(
        EDIT_SHARE.workspaceId,
        SHARE_EDITING_NOT_READY_MESSAGE,
      );

      if (!screen.queryByTestId("notice-center"))
        fireEvent.click(screen.getByTestId("notice-center-toggle"));
      fireEvent.click(
        within(rowSaying("could not finish the record")).getByRole("button", { name: "Try again" }),
      );
      await waitFor(() =>
        expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
          SHARE_EDITING_NOT_READY_MESSAGE,
        ),
      );
      expect(rowsSaying("Ask for Edit access")).toBe(0);
      expect(rowsSaying("does not have Edit access")).toBe(0);
      expect(bridge.createCollectionRecord).toHaveBeenCalledOnce();
      view.unmount();
    });
  });

  it("shows the access-ended notice for a save after the owner stops sharing", async () => {
    const bridge = collectionBridge();
    bridge.readWorkspaceText.mockResolvedValue({
      text: serializeCollectionSchema({
        name: "Tasks",
        description: null,
        fields: [{ name: "Name", type: "text" }],
        views: [],
      }),
      truncated: false,
      contentHash: "a".repeat(64),
    });
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, EDIT_SHARE));
    await runCollectionAction("collection-fields-button");
    const dialog = await screen.findByTestId("collection-fields-dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Field name" }), {
      target: { value: "Extra" },
    });
    const write = deferred<Awaited<ReturnType<typeof bridge.writeWorkspaceText>>>();
    bridge.writeWorkspaceText.mockImplementationOnce(() => write.promise);
    bridge.checkSharedViewAccess.mockResolvedValue({ status: "ended" });
    fireEvent.click(screen.getByTestId("collection-add-field"));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    focusAfterMinimum();
    await waitFor(() => expect(screen.queryByTestId("collection-fields-dialog")).toBeNull());
    await act(async () => write.reject(new Error("Your access to this share ended.")));
    await waitFor(() =>
      expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
        "Your access to this share ended.",
      ),
    );
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(screen.getByTestId("notice-center").textContent).toContain(
      "Your access to this share ended.",
    );
  });

  it.each(["registry refresh", "access check"] as const)(
    "keeps retained records and removes every write control when revocation arrives through %s while mounted",
    async (arrival) => {
      const bridge = collectionBridge();
      vi.stubGlobal("dohcDesktop", bridge);
      render(shell(bridge, EDIT_SHARE));
      await screen.findByRole("button", { name: "Retained task" });
      expect(screen.getByTestId("share-changes-send")).toBeTruthy();
      expect(offersCollectionAction("collection-fields-button")).toBe(true);
      expect(screen.getByTestId("collection-new-record")).toBeTruthy();
      expect(await screen.findByRole("button", { name: "Finish for Retained task" })).toBeTruthy();
      fireEvent.click(screen.getByTestId("collection-automations-button"));
      await screen.findByRole("switch", { name: "Finish task" });
      fireEvent.click(screen.getByRole("button", { name: "Retained task" }));
      expect(screen.getByRole("textbox")).toBeTruthy();
      await waitFor(() =>
        expect((screen.getByTestId("shared-view-refresh") as HTMLButtonElement).disabled).toBe(
          false,
        ),
      );
      if (arrival === "access check") {
        bridge.checkSharedViewAccess.mockResolvedValue({ status: "ended" });
        focusAfterMinimum();
      } else {
        bridge.getWorkspaceRegistry.mockResolvedValue({ workspaces: [ENDED_SHARE] });
        fireEvent.click(screen.getByTestId("shared-view-refresh"));
      }
      await assertReadableAndReadOnly(bridge);
      const reads = bridge.queryCollectionRecords.mock.calls.length;
      act(() => bridge.emitWorkspaceActivity({ paths: ["tasks/retained.md"] }));
      await waitFor(() =>
        expect(bridge.queryCollectionRecords.mock.calls.length).toBeGreaterThan(reads),
      );
      expect(screen.getByText("Retained task")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open Retained task" }));
      const record = await screen.findByRole("complementary", { name: "Retained task" });
      expect(
        within(within(record).getByRole("heading", { name: "Retained task" })).queryByRole(
          "button",
        ),
      ).toBeNull();
      const edit = await within(record).findByTestId("markdown-edit-toggle");
      await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
      expect(edit.hasAttribute("disabled") || edit.getAttribute("aria-disabled") === "true").toBe(
        true,
      );
      act(() => bridge.emitMenuCommand("command-palette"));
      expect(screen.queryByText("New Collection")).toBeNull();
    },
  );

  it("keeps what a recipient typed in a new row, with why, when the relay refuses the record, and opens no file tab", async () => {
    const bridge = collectionBridge();
    bridge.checkSharedViewAccess.mockResolvedValue({ status: "current", access: "edit" });
    const refused = {
      path: "tasks/Milk.md",
      recordId: "rec_abcdefghijklmnopqrstuvwxyz",
      delivery: "refused" as const,
      reason: "The owner's server did not accept this record.",
    };
    bridge.createCollectionRecord.mockResolvedValueOnce(refused);
    vi.stubGlobal("dohcDesktop", bridge);
    render(shell(bridge, EDIT_SHARE));
    await saveNewRow("Milk");
    await noticeSays("The owner's server did not accept this record.");

    expect(bridge.createCollectionRecord.mock.calls[0]![0]).toMatchObject({
      collectionPath: "tasks",
      name: "Milk",
    });
    expect(document.querySelector("[data-new-record]")?.textContent).toBe("");
    expect(screen.queryByTestId(editorTabTestId("tasks/Milk.md"))).toBeNull();

    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    fireEvent.click(
      within(screen.getByTestId("notice-center")).getByRole("button", { name: "Try again" }),
    );
    await waitFor(() => expect(bridge.createCollectionRecord).toHaveBeenCalledTimes(2));
    expect(bridge.createCollectionRecord.mock.calls[1]![0]).toMatchObject({
      collectionPath: "tasks",
    });
    expect(screen.queryByTestId(editorTabTestId("tasks/Milk.md"))).toBeNull();
  });

  it.each(["view"] as const)(
    "blocks retained creation retries and draft delivery after access narrows to %s",
    async (access) => {
      const bridge = collectionBridge();
      bridge.queryCollectionRecords.mockResolvedValue({
        collection: { path: "tasks", objectId: "schema", status: "valid", reasons: [] },
        records: [
          {
            id: "draft",
            path: "tasks/draft.md",
            conflicted: false,
            creationDelivery: "pending",
            creationCanDiscard: false,
            values: [
              {
                field: "Name",
                value: "Created draft",
                validation: { status: "valid" },
                resolvedRelations: [],
              },
            ],
          },
        ],
        groups: null,
        nextCursor: null,
      });
      bridge.createCollectionRecord.mockResolvedValueOnce({
        kind: "partial",
        created: ["tasks/Untitled.md"],
        failedStage: "index",
        reason: "index unavailable",
        retry: {
          mode: "resume",
          recordId: "rec_abcdefghijklmnopqrstuvwxyz",
          instruction: "Try again to finish this record.",
        },
      });
      vi.stubGlobal("dohcDesktop", bridge);
      render(shell(bridge, EDIT_SHARE));
      await saveNewRow("Milk");
      await noticeSays(PART_WAY);
      bridge.checkSharedViewAccess.mockResolvedValue({ status: "current", access });
      focusAfterMinimum();
      await waitFor(() => expect(screen.queryByTestId("collection-new-record")).toBeNull());
      const drafts = screen.getByTestId("collection-record-drafts");
      expect(drafts.textContent).toContain(
        "Your share access does not allow sending this draft. It is saved on this computer.",
      );
      expect(within(drafts).queryByRole("button", { name: "Try again" })).toBeNull();
      fireEvent.click(screen.getByTestId("notice-center-toggle"));
      fireEvent.click(
        within(screen.getByTestId("notice-center")).getByRole("button", { name: "Try again" }),
      );
      await waitFor(() =>
        expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
          "Your access to this share changed.",
        ),
      );
      expect(bridge.createCollectionRecord).toHaveBeenCalledOnce();
      expect(bridge.pushShareDirectWrites).toHaveBeenCalledOnce();
    },
  );
});
