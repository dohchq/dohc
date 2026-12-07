// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DatasetRequest, DatasetResult } from "@dohc/cli/dataset";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type {
  FindDatasetCollectionResult,
  TimelineEntry,
  WorkspaceUiState,
} from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { timelinePage } from "../testing/historyPageFixture";
import type { AppOpenCollection } from "./AppView";
import { consumeTransactionalRecordFocus } from "./collections/transactionalRecordFocus";
import type { ConnectedTransactionalCollectionProps } from "./ConnectedTransactionalCollection";
import type { TransactionalCollectionPageProps } from "./TransactionalCollectionPage";
import { siteTabPath, transactionalCollectionTabPath } from "./workbench/workbenchState";
import {
  HOME_STATE,
  STORED_STATE,
  WORKSPACE,
  makeBridge,
  renderShell,
} from "./DesktopWorkspaceShell.testHarness";

const page = vi.hoisted(() => ({ loading: null as Promise<void> | null }));
const app = vi.hoisted(() => ({ open: null as ((request: AppOpenCollection) => void) | null }));
vi.mock("./SitePreviewPage", () => ({
  SitePreviewPage: (props: { onOpenCollection?(request: AppOpenCollection): void }) => {
    app.open = props.onOpenCollection ?? null;
    return <button type="button">Books app</button>;
  },
}));
vi.mock("./TransactionalCollectionPage", () => ({
  TransactionalCollectionPage: (props: TransactionalCollectionPageProps) => (
    <div data-testid="collection-records">{props.panel}</div>
  ),
}));
vi.mock("./ConnectedTransactionalCollection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ConnectedTransactionalCollection")>();
  return {
    ConnectedTransactionalCollection: (props: ConnectedTransactionalCollectionProps) => {
      if (page.loading) return null;
      return <actual.ConnectedTransactionalCollection {...props} />;
    },
  };
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const budget: DatasetDescription = {
  datasetId: id(1),
  name: "Budget",
  revision: 4,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: "Expenses",
      fields: [{ fieldId: id(3), name: "Item", type: "text", required: true, unique: false }],
    },
  ],
  operations: [
    {
      operationId: id(4),
      tableId: id(2),
      name: "addRow",
      label: "Add row",
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(3)],
    },
  ],
};
const change: TimelineEntry = {
  kind: "collection",
  datasetId: budget.datasetId,
  name: "Budget",
  sortAtMs: 200,
  change: {
    revision: 4,
    operation: "addRow",
    callerReference: null,
    recordedAtMs: 200,
    approvedRevisionHash: "a".repeat(64),
    changesetBytes: 10,
    attachmentCount: 0,
  },
};
const budgetTab = transactionalCollectionTabPath("budget/dataset.json", id(2));

function collectionShell(state: WorkspaceUiState | null = null) {
  const bridge = Object.assign(makeBridge(Promise.resolve(state)), {
    findDatasetCollection: vi.fn(async (): Promise<FindDatasetCollectionResult> => ({
      status: "unavailable",
    })),
  });
  bridge.listHistory = vi.fn(async () =>
    timelinePage([change], { workspaceId: WORKSPACE.workspaceId }),
  );
  bridge.dataset = vi.fn(async (request: DatasetRequest): Promise<DatasetResult> => {
    if (request.action === "list")
      return {
        kind: "list",
        datasets: [{ ...budget, datasetPath: "budget/dataset.json" }],
        nextCursor: null,
      };
    if (request.action === "describe")
      return { kind: "description", dataset: { ...budget, datasetPath: "budget/dataset.json" } };
    if (request.action === "history")
      return {
        kind: "history",
        datasetId: budget.datasetId,
        headRevision: 4,
        nextBeforeRevision: null,
        entries: [
          {
            revision: 4,
            operation: "addRow",
            callerReference: null,
            recordedAtMs: 200,
            approvedRevisionHash: "a".repeat(64),
            changesetBytes: 10,
            attachmentCount: 0,
          },
        ],
      };
    throw new Error(`Unexpected dataset action: ${request.action}`);
  });
  renderShell(bridge);
  return bridge;
}

async function collectionRow(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByTestId("titlebar-about-sidebar");
  await user.click(screen.getByTestId("sidebar-nav-history"));
  return screen.findByTestId("history-collection-open");
}

describe("a Collection change in the History timeline", () => {
  it("opens its Collection's History by click, again once the Collection is open", async () => {
    const user = userEvent.setup();
    collectionShell();
    const row = await collectionRow(user);
    await user.click(row);
    expect(
      await within(screen.getByTestId("editor-group-primary")).findByTestId("collection-records"),
    ).toBeTruthy();
    const history = await screen.findByRole("complementary", { name: "History of Budget" });
    expect(await within(history).findByText("addRow")).toBeTruthy();

    await user.click(within(history).getByRole("button", { name: "Close history" }));
    expect(screen.queryByRole("complementary", { name: "History of Budget" })).toBeNull();
    await user.click(screen.getByTestId("sidebar-nav-history"));
    await user.click(await screen.findByTestId("history-collection-open"));
    expect(await screen.findByRole("complementary", { name: "History of Budget" })).toBeTruthy();
  });

  it("opens its Collection's History by keyboard", async () => {
    const user = userEvent.setup();
    collectionShell();
    (await collectionRow(user)).focus();
    await user.keyboard("{Enter}");
    expect(
      await within(screen.getByTestId("editor-group-primary")).findByTestId("collection-records"),
    ).toBeTruthy();
    const history = await screen.findByRole("complementary", { name: "History of Budget" });
    expect(await within(history).findByText("addRow")).toBeTruthy();
    expect(document.activeElement).toBe(history);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary", { name: "History of Budget" })).toBeNull();
  });

  it("opens one History when its Collection shows in two editor groups", async () => {
    const user = userEvent.setup();
    collectionShell({
      ...STORED_STATE,
      activeEditorGroup: "right",
      editorGroups: [
        { id: "primary", tabs: [budgetTab], activeTab: budgetTab, size: 0.5 },
        { id: "right", tabs: [budgetTab], activeTab: budgetTab, size: 0.5 },
      ],
    });
    for (const group of ["primary", "right"]) {
      expect(
        await within(screen.getByTestId(`editor-group-${group}`)).findByTestId(
          "collection-records",
        ),
      ).toBeTruthy();
    }
    await user.click(await collectionRow(user));
    const [history, ...more] = await screen.findAllByRole("complementary", {
      name: "History of Budget",
    });
    expect(more).toEqual([]);
    expect(screen.getByTestId("editor-group-right").contains(history!)).toBe(true);
    await user.click(within(history!).getByRole("button", { name: "Close history" }));
    expect(screen.queryAllByRole("complementary", { name: "History of Budget" })).toEqual([]);
  });

  it("opens the Collection without History after the row's tab closed while it loaded", async () => {
    const loading = deferred();
    page.loading = loading.promise;
    try {
      const user = userEvent.setup();
      collectionShell(HOME_STATE);
      await user.click(await collectionRow(user));
      await user.click(await screen.findByRole("button", { name: "Close Expenses" }));
      page.loading = null;
      loading.resolve();

      await user.click(
        within(screen.getByRole("region", { name: "Collections" })).getByRole("button", {
          name: "Expenses",
        }),
      );
      expect(
        await within(screen.getByTestId("editor-group-primary")).findByTestId("collection-records"),
      ).toBeTruthy();
      expect(screen.queryByRole("complementary", { name: "History of Budget" })).toBeNull();
    } finally {
      page.loading = null;
      loading.resolve();
    }
  });
});

describe("an app's request to open its table", () => {
  it("shows the table beside the app, then opens its History there without taking focus", async () => {
    const appTab = siteTabPath("apps/books");
    collectionShell({
      ...STORED_STATE,
      editorGroups: [{ id: "primary", tabs: [appTab], activeTab: appTab, size: 1 }],
    });
    const books = await screen.findByRole("button", { name: "Books app" });
    await screen.findByTestId("titlebar-about-sidebar");
    books.focus();
    const request = (history: boolean): AppOpenCollection => ({
      viewId: "books",
      kind: "app-open-collection",
      datasetPath: "budget/dataset.json",
      datasetId: budget.datasetId,
      tableId: id(2),
      history,
    });

    act(() => app.open!(request(false)));
    const groups = await screen.findAllByTestId(/^editor-group-[0-9a-f]{8}-/);
    expect(groups).toHaveLength(1);
    expect(await within(groups[0]!).findByTestId("collection-records")).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "History of Budget" })).toBeNull();

    act(() => app.open!(request(true)));
    const history = await screen.findByRole("complementary", { name: "History of Budget" });
    expect(groups[0]!.contains(history)).toBe(true);
    // The app's page lies over its group's slot, outside the group's element.
    expect(books.closest('[data-app-group-id="primary"]:not(.hidden)')).toBeTruthy();
    expect(document.activeElement).toBe(books);
  });

  // A press in an app doesn't make its group the focused one, as the browser tells the window nothing of it.
  it("opens History beside the app while the table beside it is the focused group", async () => {
    const appTab = siteTabPath("apps/books");
    collectionShell({
      ...STORED_STATE,
      activeEditorGroup: "right",
      editorGroups: [
        { id: "primary", tabs: [appTab], activeTab: appTab, size: 0.5 },
        { id: "right", tabs: [budgetTab], activeTab: budgetTab, size: 0.5 },
      ],
    });
    await screen.findByRole("button", { name: "Books app" });
    const right = screen.getByTestId("editor-group-right");
    expect(await within(right).findByTestId("collection-records")).toBeTruthy();

    act(() =>
      app.open!({
        viewId: "books",
        kind: "app-open-collection",
        datasetPath: "budget/dataset.json",
        datasetId: budget.datasetId,
        tableId: id(2),
        history: true,
      }),
    );
    const history = await screen.findByRole("complementary", { name: "History of Budget" });
    expect(right.contains(history)).toBe(true);
  });

  it("asks the table it shows beside the app to open the record the app asks to edit", async () => {
    const appTab = siteTabPath("apps/books");
    collectionShell({
      ...STORED_STATE,
      editorGroups: [{ id: "primary", tabs: [appTab], activeTab: appTab, size: 1 }],
    });
    await screen.findByRole("button", { name: "Books app" });
    await screen.findByTestId("titlebar-about-sidebar");

    act(() =>
      app.open!({
        viewId: "books",
        kind: "app-open-collection",
        datasetPath: "budget/dataset.json",
        datasetId: budget.datasetId,
        tableId: id(2),
        history: false,
        recordKey: "7",
      }),
    );
    const [beside] = await screen.findAllByTestId(/^editor-group-[0-9a-f]{8}-/);
    const scope = {
      workspaceId: WORKSPACE.workspaceId,
      datasetPath: "budget/dataset.json",
      tableId: id(2),
      datasetId: budget.datasetId,
    };
    expect(consumeTransactionalRecordFocus({ ...scope, groupId: "primary" })).toBeNull();
    expect(
      consumeTransactionalRecordFocus({
        ...scope,
        groupId: beside!.dataset.testid!.slice("editor-group-".length),
      }),
    ).toMatchObject({ lookup: { kind: "key", recordKey: "7" }, edit: true });
    expect(screen.queryByRole("complementary", { name: "History of Budget" })).toBeNull();
  });
});

describe("the Collections section", () => {
  it("shows its controls once the list has loaded, and keeps them while the archived list loads", async () => {
    const user = userEvent.setup();
    const listed = deferred<DatasetResult>();
    const bridge = makeBridge(Promise.resolve(HOME_STATE));
    bridge.dataset = vi.fn(async (request: DatasetRequest): Promise<DatasetResult> => {
      if (request.action !== "list")
        throw new Error(`Unexpected dataset action: ${request.action}`);
      return request.includeArchived
        ? await new Promise<DatasetResult>(() => {})
        : await listed.promise;
    });
    renderShell(bridge);
    await waitFor(() => expect(bridge.dataset).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Collections actions" })).toBeNull();

    await act(async () => listed.resolve({ kind: "list", datasets: [], nextCursor: null }));
    await user.click(await screen.findByRole("button", { name: "Collections actions" }));
    expect(screen.getByTestId("explorer-collections-empty").textContent).toBe(
      "No Collections yet.",
    );
    await user.click(screen.getByRole("menuitemradio", { name: "Show archived Collections" }));
    expect(screen.queryByTestId("explorer-collections-empty")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Collections actions" }));
    expect(screen.getByRole("menuitem", { name: "Restore from recovery file…" })).toBeTruthy();
    expect(
      screen
        .getByRole("menuitemradio", { name: "Show archived Collections" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("leaves Try again in its place when the archived list can't be read, and reads it again from there", async () => {
    const user = userEvent.setup();
    const archived = [deferred<DatasetResult>(), deferred<DatasetResult>()];
    let archivedReads = 0;
    const bridge = makeBridge(Promise.resolve(HOME_STATE));
    bridge.dataset = vi.fn(async (request: DatasetRequest): Promise<DatasetResult> => {
      if (request.action !== "list")
        throw new Error(`Unexpected dataset action: ${request.action}`);
      if (!request.includeArchived) return { kind: "list", datasets: [], nextCursor: null };
      const read = archived[archivedReads++];
      if (!read) throw new Error("Unexpected archived list read");
      return await read.promise;
    });
    renderShell(bridge);

    await user.click(await screen.findByRole("button", { name: "Collections actions" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Show archived Collections" }));
    await act(async () => archived[0]!.reject(new Error("The archived list could not be read.")));
    const failed = await screen.findByTestId("collections-failed");
    expect(screen.queryByTestId("explorer-collections-empty")).toBeNull();

    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(screen.queryByTestId("collections-failed")).toBeNull();
    expect(screen.queryByTestId("explorer-collections-empty")).toBeNull();
    await act(async () => archived[1]!.resolve({ kind: "list", datasets: [], nextCursor: null }));
    expect(screen.getByTestId("explorer-collections-empty").textContent).toBe(
      "No Collections yet.",
    );
    expect(archivedReads).toBe(2);
  });
});
