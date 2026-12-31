// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type {
  ImportWorkspaceFilesResult,
  SearchResultsEvent,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import { collectionsRefusalError } from "../../ipc/errorWords";
import { deferred } from "../../testing/deferred";
import { useInstallationNotices } from "../shell/installationNotices";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasAdd } from "./CanvasAdd";
import { insideFolders } from "./fileScope";
import { CanvasTablePaste } from "./CanvasTablePaste";
import { hearListAccount, resetListAccountForTests } from "../listAccount";
import { canvasFolder, newCanvas } from "./canvasStore";
import { importCanvasFiles } from "./canvasImport";
import { sourceName } from "./canvasReport";
import { canvasContext } from "./canvasContext.testSupport";
import type { CanvasContext, Source } from "./types";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

type OnTables = (
  listener: (event: { workspaceId: string; datasetId?: string }) => void,
) => () => void;
const api = vi.hoisted(() => ({
  workspaceSearch: vi.fn(async () => ({ results: [] as unknown[], complete: true })),
  onWorkspaceActivity: vi.fn<(listener: (event: WorkspaceActivityEvent) => void) => () => void>(
    () => vi.fn(),
  ),
  onSearchResults: vi.fn<(listener: (batch: SearchResultsEvent) => void) => () => void>(() =>
    vi.fn(),
  ),
  onCollectionRecordsChanged: vi.fn<OnTables>(() => vi.fn()),
  onCollectionRulesChanged: vi.fn<OnTables>(() => vi.fn()),
  onCollectionCopyChanged: vi.fn<OnTables>(() => vi.fn()),
  onAutomationRunsChanged: vi.fn<OnTables>(() => vi.fn()),
  searchWorkspace:
    vi.fn<(input: { searchId: string; query: string }) => Promise<{ status: string }>>(),
  cancelWorkspaceSearch: vi.fn(async () => {}),
  describeWorkReferences: vi.fn(),
  listSites: vi.fn(async () => ({
    sites: [
      {
        root: "orders",
        authority: { kind: "workspace" },
        title: "Place order",
        sourceFiles: ["orders/app.publish.json"],
      },
      {
        root: "report",
        authority: { kind: "workspace" },
        title: "Report",
        kind: "static",
        entryPath: "report/index.html",
        sourceFiles: ["report/index.html"],
      },
      {
        root: "web",
        authority: { kind: "workspace" },
        title: "Vite site",
        kind: "package",
        entryPath: "web/index.html",
        sourceFiles: ["web/index.html", "web/package.json"],
      },
      {
        root: "shared",
        authority: { kind: "share" },
        title: "Private tool",
        sourceFiles: ["shared/app.publish.json"],
      },
    ],
  })),
  dataset: vi.fn<(input: { after?: string; action?: string }) => Promise<unknown>>(
    async ({ after, action }) =>
      action === "invoke"
        ? { kind: "invoked", result: { rows: [], nextCursor: null } }
        : {
            kind: "list",
            nextCursor: after ? null : "second",
            datasets: after
              ? [
                  {
                    datasetId: "stock",
                    datasetPath: "orders/dataset.json",
                    name: "Stock",
                    operations: [
                      {
                        kind: "read",
                        readOnly: true,
                        tableId: "item",
                        fieldIds: ["status", "due"],
                      },
                    ],
                    tables: [
                      {
                        tableId: "item",
                        name: "Items",
                        fields: [
                          {
                            fieldId: "status",
                            name: "Status",
                            type: "select",
                            options: ["Open", "Done"],
                          },
                          { fieldId: "due", name: "Due", type: "date" },
                          { fieldId: "internal", name: "Internal", type: "date" },
                        ],
                      },
                    ],
                  },
                ]
              : [
                  {
                    datasetId: "old",
                    datasetPath: "archive/dataset.json",
                    archived: true,
                    tables: [{ tableId: "old", name: "Archived" }],
                  },
                  {
                    datasetId: "wrong",
                    datasetPath: null,
                    tables: [{ tableId: "bad", name: "Ambiguous" }],
                  },
                ],
          },
  ),
  importWorkspaceFiles: vi.fn<() => Promise<ImportWorkspaceFilesResult>>(),
  writeWorkspaceAsset: vi.fn(async () => {}),
  getDroppedFilePaths: ([file]: File[]) => (file.name === "virtual" ? [] : ["C:/in/" + file.name]),
  createWorkspaceFile: vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  })),
  createWorkspaceFolder: vi.fn(),
  deleteWorkspacePath: vi.fn(async () => {}),
  cloudStatus: vi.fn(async () => ({})),
  keepCollectionsHere: vi.fn(async () => ({ kept: true })),
}));
vi.mock("../bridge", () => ({ bridge: () => api }));
const listed = api.dataset.getMockImplementation()!;

function answers(entries: SearchResultsEvent["entries"]) {
  return async ({ searchId }: { searchId: string }) => {
    api.onSearchResults.mock.calls.at(-1)![0]({ searchId, done: true, limitHit: false, entries });
    return { status: "accepted" };
  };
}
const findsNothing = answers([]);
api.searchWorkspace.mockImplementation(findsNothing);
const recallsNothing = api.workspaceSearch.getMockImplementation()!;

const fairId = "f0d85ec8-19ab-4aea-848a-e059e96b6a80";
const folder = canvasFolder(fairId);

function context() {
  return canvasContext({
    title: "Print fair",
    canvasTitles: new Map([[folder, "Print fair"]]),
    folder,
    folders: [folder, "orders"],
    files: [
      { path: folder + "/canvas.dohc.json", kind: "file" },
      { path: folder + "/canvas.background.svg", kind: "file" },
      { path: folder + "/flyer.pdf", kind: "file" },
      { path: "orders/intro.md", kind: "file" },
    ],
    revision: 1,
    placeLater: vi.fn(async () => undefined),
  });
}

it("pastes screenshot bytes without a file picker or a path on disk", async () => {
  const ctx = context();
  const image = new File(["test"], "virtual", { type: "image/png" });
  const bytes = new Uint8Array([1, 2, 3, 4]);
  Object.assign(image, { arrayBuffer: async () => bytes.buffer });
  await importCanvasFiles(ctx, [image]);
  expect(api.importWorkspaceFiles).not.toHaveBeenCalled();
  expect(api.writeWorkspaceAsset).toHaveBeenCalledWith({
    workspaceId: "home",
    relativePath: expect.stringMatching(/\.png$/),
    bytes,
  });
  expect(ctx.open).toHaveBeenCalledWith(
    [{ kind: "file", path: expect.stringContaining(folder + "/") }],
    undefined,
  );
  expect(ctx.report).not.toHaveBeenCalled();
});

it("leaves out a pasted picture over 10 MB, and says how to add it", async () => {
  const ctx = context();
  const image = new File([], "virtual", { type: "image/png" });
  Object.defineProperty(image, "size", { value: 10 * 1024 * 1024 + 1 });
  await importCanvasFiles(ctx, [image]);
  expect(ctx.refuseAdd).toHaveBeenCalledOnce();
  expect(api.writeWorkspaceAsset).not.toHaveBeenCalled();
  expect(ctx.open).not.toHaveBeenCalled();
  expect(ctx.report).toHaveBeenCalledWith(
    "virtual is over 10 MB. Save it to your device, then drop the file here.",
  );
});

const filePreview = (path: string) => <p>Viewing {path}</p>;
function picker(
  ctx = context(),
  props: Omit<ComponentProps<typeof CanvasAdd>, "ctx" | "close"> = { preview: filePreview },
) {
  const close = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <CanvasAdd ctx={ctx} close={close} {...props} />
    </WorkspaceSessionProvider>,
  );
  return { ctx, close };
}

afterEach(() => {
  cleanup();
  resetListAccountForTests();
  vi.clearAllMocks();
  api.searchWorkspace.mockImplementation(findsNothing);
  api.workspaceSearch.mockImplementation(recallsNothing);
  api.describeWorkReferences.mockReset();
  api.dataset.mockImplementation(listed);
});

// A fresh home: no lists yet, and creation approves exactly the definition it was sent.
function emptyHome() {
  api.dataset.mockImplementation(async (input) =>
    input.action === "create"
      ? {
          kind: "approved",
          revision: {
            datasetId: (input as { definition: DatasetDefinition }).definition.datasetId,
            definition: (input as { definition: DatasetDefinition }).definition,
          },
        }
      : { kind: "list", nextCursor: null, datasets: [] },
  );
  return picker();
}
const created = () =>
  (
    api.dataset.mock.calls.find(([input]) => input.action === "create")![0] as {
      definition: DatasetDefinition;
    }
  ).definition;

it("retries the same approved table and rows after the replies to both writes are lost", async () => {
  const ctx = context(),
    close = vi.fn();
  api.dataset
    .mockRejectedValueOnce(Error("No reply"))
    .mockImplementationOnce(async (input) => {
      const { definition } = input as { definition: DatasetDefinition };
      return {
        kind: "approved",
        revision: {
          definition,
          datasetId: definition.datasetId,
          revision: 1,
          revisionSha256: "b".repeat(64),
        },
      };
    })
    .mockRejectedValueOnce(Error("Connection lost"))
    .mockResolvedValueOnce({ kind: "invoked-many", rows: [{ kind: "saved" }, { kind: "saved" }] });
  render(
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <CanvasTablePaste
        text={"ID\tQty\n007\t-1\n008\t2"}
        ctx={ctx}
        synced={false}
        close={close}
        pasteText={vi.fn()}
      />
    </WorkspaceSessionProvider>,
  );
  const click = async (name: string) =>
    fireEvent.click(await screen.findByRole("button", { name }));
  await click("Create table");
  await click("Try again");
  await screen.findByText("Connection lost");
  expect(api.dataset.mock.calls[1]).toEqual(api.dataset.mock.calls[0]);
  expect(api.createWorkspaceFile).toHaveBeenCalledOnce();
  expect(api.deleteWorkspacePath).not.toHaveBeenCalled();
  expect(ctx.open).not.toHaveBeenCalled();
  await click("Resume");
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(api.dataset).toHaveBeenCalledTimes(4);
  expect(api.dataset.mock.calls[3]).toEqual(api.dataset.mock.calls[2]);
  expect(api.dataset.mock.calls[3]![0]).toMatchObject({
    action: "invokeMany",
    expectedDatasetId: created().datasetId,
    revisionSha256: "b".repeat(64),
    onlyHere: true,
  });
  expect(api.deleteWorkspacePath).toHaveBeenCalledOnce();
  expect(ctx.open).toHaveBeenCalledOnce();
});

it.each(["stopped", "final reply pending"])(
  "retires an interrupted paste on account switch and points to its one table and report (%s)",
  async (state) => {
    const ctx = context();
    const last = deferred<unknown>();
    api.dataset
      .mockImplementationOnce(async (input) => {
        const { definition } = input as { definition: DatasetDefinition };
        return {
          kind: "approved",
          revision: {
            definition,
            datasetId: definition.datasetId,
            revision: 1,
            revisionSha256: "c".repeat(64),
          },
        };
      })
      .mockImplementationOnce(async () => {
        if (state === "stopped") throw Error("Connection lost");
        return last.promise;
      });
    function Sheet() {
      const [open, setOpen] = useState(true);
      return open ? (
        <CanvasTablePaste
          ctx={ctx}
          text={"SKU\tQty\n007\t1"}
          synced={false}
          close={() => setOpen(false)}
          pasteText={vi.fn()}
        />
      ) : null;
    }
    render(
      <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
        <Sheet />
      </WorkspaceSessionProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Create table" }));
    await screen.findByRole("button", { name: state === "stopped" ? "Resume" : "Stop" });
    await act(async () =>
      hearListAccount(
        { account: "second", expired: false, relay: null, changes: 1, answer: 1 },
        true,
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    if (state !== "stopped")
      await act(async () => last.resolve({ kind: "invoked-many", rows: [{ kind: "saved" }] }));
    expect(ctx.placeLater).not.toHaveBeenCalled();
    expect(api.deleteWorkspacePath).not.toHaveBeenCalled();
    expect(ctx.notice).toHaveBeenCalledWith(
      expect.stringContaining(
        created().name + (state === "stopped" ? " from the Library" : " is ready in the Library"),
      ),
    );
    expect(ctx.notice).toHaveBeenCalledWith(
      expect.stringContaining(api.createWorkspaceFile.mock.calls[0]![0].relativePath),
    );
  },
);

it("starts a blank table, board or calendar from an empty home and places it", async () => {
  for (const [section, view] of [
    ["Table", undefined],
    ["Board", "board"],
    ["Calendar", "calendar"],
  ] as const) {
    const { ctx, close } = emptyHome();
    fireEvent.click(screen.getByRole("button", { name: section }));
    fireEvent.click(await screen.findByRole("button", { name: /^New / }));
    expect(screen.getByRole("heading").textContent).toBe("New " + section.toLowerCase());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Tasks" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    const definition = created();
    const [table] = definition.tables;
    expect(definition.schemaPath).toBe("Tasks/schema.sql");
    // "edit" opens a table ready for its first record.
    expect(ctx.open).toHaveBeenCalledExactlyOnceWith(
      {
        kind: "table",
        path: "Tasks/dataset.json",
        datasetId: definition.datasetId,
        tableId: table!.tableId,
        name: "Tasks",
        ...(view && { view: { kind: view, field: table!.fields[2]!.fieldId } }),
      },
      undefined,
      view ? undefined : "edit",
    );
    // A failure to place it names the list, not its dataset.json.
    expect(sourceName(vi.mocked(ctx.open).mock.calls[0]![0] as Source)).toBe("Tasks");
    expect(ctx.refresh).toHaveBeenCalled();
    cleanup();
    vi.clearAllMocks();
  }
});

it("starts a new list with a free name, selected, so Enter creates it", async () => {
  const { ctx, close } = emptyHome();
  ctx.files = [...ctx.files, { path: "Tasks/dataset.json", kind: "file" }];
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  fireEvent.click(await screen.findByRole("button", { name: "New table" }));
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  expect(input.value).toBe("Tasks 2");
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, "Tasks 2".length]);
  fireEvent.submit(input.form!);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(created().schemaPath).toBe("Tasks 2/schema.sql");
});

it("keeps a taken name and a refused store from creating anything", async () => {
  emptyHome();
  fireEvent.click(screen.getByRole("button", { name: "Board" }));
  fireEvent.click(await screen.findByRole("button", { name: "New board" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Orders" } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(screen.getByRole("alert").textContent).toBe("Orders already exists.");
  cleanup();
  api.dataset.mockRejectedValueOnce(
    collectionsRefusalError({ kind: "unclaimed", words: "Choose a computer." }),
  );
  picker();
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  const choose = await screen.findByRole("button", { name: "Use this computer" });
  expect(screen.queryByRole("button", { name: "New table" })).toBeNull();
  fireEvent.click(choose);
  await screen.findByRole("button", { name: "New table" });
  expect(api.dataset.mock.calls.some(([input]) => input.action === "create")).toBe(false);
});

it("keeps the draft when creation is refused and creates only after the person retries", async () => {
  const { close } = emptyHome();
  const creates = () => api.dataset.mock.calls.filter(([input]) => input.action === "create");
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  fireEvent.click(await screen.findByRole("button", { name: "New table" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Tasks" } });
  api.dataset.mockRejectedValueOnce(
    collectionsRefusalError({ kind: "unclaimed", words: "Choose a computer." }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  const consent = await screen.findByRole("button", { name: "Use this computer" });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Try again" }).disabled).toBe(true);
  fireEvent.click(consent);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(api.keepCollectionsHere).toHaveBeenCalledOnce();
  expect(creates()).toHaveLength(1);
  expect(close).not.toHaveBeenCalled();
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Tasks");
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(creates()).toHaveLength(2);
  expect(creates()[1]![0]).toEqual(creates()[0]![0]);
});

it.each([
  new Error("Source capture interrupted."),
  collectionsRefusalError({ kind: "changed", words: "Storage changed while saving." }),
])(
  "retries with the original definition after writing source files and receiving %s",
  async (error) => {
    const { ctx, close } = emptyHome();
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
    fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "Trips" } });
    fireEvent.click(await screen.findByRole("button", { name: "New calendar" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("Trips");
    const pending = deferred<never>();
    api.dataset.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Back" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Board" }).disabled).toBe(true);
    const definition = created();
    ctx.files = [{ path: "Trips/schema.sql", kind: "file" }];
    pending.reject(error);
    await screen.findByRole("alert");
    const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Try again" });
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(api.dataset).toHaveBeenLastCalledWith({
      action: "create",
      workspaceId: "home",
      definition,
    });
    expect(ctx.open).toHaveBeenCalledOnce();
  },
);

it("finishes a list by itself for someone who closes its form, and offers a failed one again", async () => {
  const { ctx, close } = emptyHome();
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  fireEvent.click(await screen.findByRole("button", { name: "New table" }));
  const pending = deferred<never>();
  api.dataset.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  const definition = created();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledOnce();
  expect(ctx.notice).toHaveBeenCalledExactlyOnceWith("Tasks goes on Print fair when it’s ready.");
  cleanup();

  const error = new Error("Source capture interrupted.");
  pending.reject(error);
  await waitFor(() => expect(ctx.report).toHaveBeenCalledOnce());
  const [words, cause, again, identity] = vi.mocked(ctx.report).mock.calls[0]!;
  // Its own notice, so a second list that fails doesn't take this one's Try again.
  expect([words, cause, identity]).toEqual([
    "Couldn’t create Tasks.",
    error,
    "canvas-new-list:" + definition.datasetId,
  ]);
  expect(ctx.placeLater).not.toHaveBeenCalled();
  again!();
  await waitFor(() => expect(ctx.placeLater).toHaveBeenCalledOnce());
  expect(api.dataset).toHaveBeenLastCalledWith({
    action: "create",
    workspaceId: "home",
    definition,
  });
  expect(ctx.placeLater).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "table", datasetId: definition.datasetId }),
  );
  expect(ctx.open).not.toHaveBeenCalled();
  expect(ctx.notice).toHaveBeenCalledOnce();
  expect(ctx.report).toHaveBeenCalledOnce();
});

it("keeps a new list's name for it while it is being made", async () => {
  emptyHome();
  cleanup();
  const ctx = context();
  const sheet = (key: string) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd key={key} ctx={ctx} close={vi.fn()} />
    </WorkspaceSessionProvider>
  );
  const openForm = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    fireEvent.click(await screen.findByRole("button", { name: "New table" }));
    return screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  };
  const view = render(sheet("first"));
  await openForm();
  const pending = deferred<never>();
  api.dataset.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole("button", { name: "Create" }));

  view.rerender(sheet("second"));
  expect((await openForm()).value).toBe("Tasks 2");
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "tasks" } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(screen.getByRole("alert").textContent).toBe("tasks already exists.");
  expect(api.dataset.mock.calls.filter(([input]) => input.action === "create")).toHaveLength(1);

  // One that failed gives its name back.
  pending.reject(new Error("Source capture interrupted."));
  await waitFor(() => expect(ctx.report).toHaveBeenCalledOnce());
  view.rerender(sheet("third"));
  expect((await openForm()).value).toBe("Tasks");
  // Trying the failed one again leaves the name with the list that took it.
  const newer = deferred<never>();
  api.dataset.mockReturnValueOnce(newer.promise);
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  api.dataset.mockRejectedValueOnce(new Error("Tasks already exists."));
  act(() => vi.mocked(ctx.report).mock.calls[0]![2]!());
  await waitFor(() => expect(ctx.report).toHaveBeenCalledTimes(2));
  view.rerender(sheet("fourth"));
  expect((await openForm()).value).toBe("Tasks 2");
  newer.reject(new Error("Source capture interrupted."));
  await waitFor(() => expect(ctx.report).toHaveBeenCalledTimes(3));
});

it.each([true, false])(
  "says in the next home that a list was left behind (form closed first: %s)",
  async (closed) => {
    const { ctx } = emptyHome();
    const live = { current: true };
    ctx.appEdits = { live, pending: new Set(), listeners: new Set() };
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    fireEvent.click(await screen.findByRole("button", { name: "New table" }));
    const pending = deferred<never>();
    api.dataset.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    // With the form open, main can answer before React cleans up after the old home.
    if (closed) {
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      cleanup();
    }
    live.current = false;
    const next = vi.fn();
    renderHook(() => useInstallationNotices(next));

    pending.reject(new Error("The workspace changed."));
    await waitFor(() =>
      expect(next).toHaveBeenCalledExactlyOnceWith({
        message:
          "You left before Tasks was ready for Print fair. If it isn’t in that home’s Library, add it again there.",
        serverUrl: null,
      }),
    );
    expect(ctx.report).not.toHaveBeenCalled();
    expect(ctx.open).not.toHaveBeenCalled();
  },
);

it("offers the local table choice on an attached folder and waits for consent", async () => {
  api.dataset.mockRejectedValueOnce(
    collectionsRefusalError({ kind: "unclaimed", words: "Choose a computer." }),
  );
  picker();
  const choose = await screen.findByRole("button", { name: "Use this computer" });
  expect(api.keepCollectionsHere).not.toHaveBeenCalled();
  fireEvent.click(choose);
  await screen.findByText("Items");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("offers the live apps and addressed tables, hiding shared apps, sites that build and unavailable lists", async () => {
  const { ctx, close } = picker();
  const table = await screen.findByRole("button", { name: "Add Items, table, Stock" });
  expect(screen.getByText("Place order")).toBeTruthy();
  // A folder with only index.html is an app too.
  expect(screen.getByRole("button", { name: "Add Report, app, report" })).toBeTruthy();
  expect(
    screen.queryByText(/Archived|Ambiguous|Private tool|Vite site|canvas\.dohc\.json/),
  ).toBeNull();
  fireEvent.click(table);
  expect(ctx.open).toHaveBeenCalledWith({
    kind: "table",
    path: "orders/dataset.json",
    datasetId: "stock",
    tableId: "item",
    name: "Items",
  });
  expect(sourceName(vi.mocked(ctx.open).mock.calls[0]![0] as Source)).toBe("Items");
  expect(close).toHaveBeenCalledOnce();
});

it("shows a second line only for a shared name or an app that can use the internet", async () => {
  const ctx = context();
  ctx.directOpen = true;
  api.listSites.mockResolvedValueOnce({
    sites: ["garden", `${folder}/orders`, "orders"].map((root) => ({
      root,
      authority: { kind: "workspace" },
      title: root === "garden" ? "Garden" : "Orders",
      sourceFiles: [`${root}/${root === "garden" ? "index.html" : "app.publish.json"}`],
    })),
  });
  picker(ctx, { onThread: vi.fn() });
  await screen.findByText("Garden");
  await screen.findByText("Items");
  expect(screen.getByText("Link thread")).toBeTruthy();
  expect([...document.querySelectorAll(".cv-add-entry > small")].map((e) => e.textContent)).toEqual(
    ["Can use the internet", "Print fair/orders", "orders"],
  );
});

it("shows only apps from Quick add, with a way back to the Library", async () => {
  picker(context(), { initialSection: "Apps" });
  await screen.findByText("Place order");
  expect(screen.queryByText("Note")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("heading").textContent).toBe("Add to canvas");
  expect(screen.getByText("Note")).toBeTruthy();
});

it("opens a named board draft from Add and keeps the query on Back", async () => {
  const { ctx } = emptyHome();
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "new board Spring Fair" } });
  await screen.findByRole("button", { name: "New board, Spring Fair" });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(screen.queryByLabelText("Name")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("Spring Fair");
  // The name is all it asks for.
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("new board Spring Fair");
  expect(ctx.open).not.toHaveBeenCalled();
  expect(api.dataset.mock.calls.some(([input]) => input.action === "create")).toBe(false);
});

it("reuses a named list or note before creating another one", async () => {
  const { ctx } = picker();
  await screen.findByText("Items");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "list Items" } });
  expect(screen.queryByText("New table")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledWith(expect.objectContaining({ tableId: "item" }));
  fireEvent.change(input, { target: { value: "note Intro" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: "orders/intro.md" });
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
});

it.each([
  ["board Items", "board", "status"],
  ["Items calendar", "calendar", "due"],
])("reuses the requested view for %s on Enter", async (value, kind, field) => {
  const { ctx } = picker();
  await screen.findByText("Items");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ tableId: "item", view: { kind, field } }),
  );
});

it.each([
  ["Task board", "Task", "board"],
  ["Tasks calendar", "Tasks", "calendar"],
])("prefers the explicit view in %s", async (value, name, kind) => {
  emptyHome();
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value } });
  await screen.findByText(/^New (board|calendar|table)$/);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole("heading").textContent).toBe("New " + kind);
  expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe(name);
});

it("offers familiar names and takes a web address only as far as the editable form", async () => {
  const { ctx } = picker();
  await screen.findByText("Items");
  const input = screen.getByLabelText("Search library");
  for (const [value, label] of [
    ["notes", "Note"],
    ["lists", "New table"],
    ["kanban", "New board"],
    ["calendars", "New calendar"],
    ["Groceries board", "New board"],
    ["plan.md", "No matches"],
  ] as const) {
    fireEvent.change(input, { target: { value } });
    expect(screen.getByText(label)).toBeTruthy();
  }
  fireEvent.change(input, { target: { value: "files" } });
  expect(
    screen
      .getAllByRole("button", { name: "Import files" })
      .some((button) => button.classList.contains("cv-add-entry")),
  ).toBe(true);
  const address = "https://example.org/March";
  fireEvent.change(input, { target: { value: address } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByLabelText<HTMLInputElement>("Web address").value).toBe(address);
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("Back"));
  expect(screen.getByLabelText<HTMLInputElement>("Search library").value).toBe(address);
});

it("keeps a failed lookup from turning Enter into a write", async () => {
  api.dataset.mockRejectedValueOnce(new Error("offline"));
  picker();
  await screen.findByRole("alert");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "notes" } });
  expect(screen.getByText("Note")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "list" } });
  expect(screen.queryByText("New table")).toBeNull();
});

it.each([
  ["byte-limited", "😀".repeat(120), "😀".repeat(63), ""],
  [
    "accent-folded",
    "界".repeat(82) + "résumé",
    "界".repeat(82) + "resume",
    "界".repeat(82) + "resum",
  ],
  ["previously cleaned", "界".repeat(90) + "?", "界".repeat(90), "界".repeat(84)],
])("finds the %s note by the original long title", async (_, title, stem, shorter) => {
  const ctx = context();
  const path = folder + "/" + stem + ".md";
  ctx.files = [shorter, stem]
    .filter(Boolean)
    .map((name) => ({ kind: "file", path: folder + "/" + name + ".md" }));
  picker(ctx, {});
  await screen.findByText("Items");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "note " + title } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path });
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
});

it("doesn't turn a named note into a match from a deleted canvas or a fallback file name", async () => {
  const ctx = context();
  ctx.files = [
    { path: "canvas-old/Receipts.md", kind: "file" },
    { path: "Untitled.md", kind: "file" },
    { path: "Q1 Budget.md", kind: "file" },
    { path: "Q1  Budget.md", kind: "file" },
    { path: "Resume.md", kind: "file" },
    { path: "Résumé.md", kind: "file" },
  ];
  picker(ctx, { deletedFolders: new Set(["canvas-old"]) });
  await screen.findByText("Items");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "note Receipts" } });
  expect(screen.queryByText("Receipts.md")).toBeNull();
  fireEvent.change(input, { target: { value: "note ..." } });
  expect(screen.queryByText("Untitled.md")).toBeNull();
  fireEvent.change(input, { target: { value: "note Untitled" } });
  expect(screen.getByText("Untitled.md")).toBeTruthy();
  fireEvent.change(input, { target: { value: "note Q1: Budget" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: "Q1 Budget.md" });
  fireEvent.change(input, { target: { value: "note Q1  Budget" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenLastCalledWith({ kind: "file", path: "Q1  Budget.md" });
  fireEvent.change(input, { target: { value: "note Résumé" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenLastCalledWith({ kind: "file", path: "Résumé.md" });
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
});

it.each([
  ["Q1  Budget.MD", "note Q1  Budget.MD"],
  ["Q1  Budget.md", "note q1  budget"],
  ["Résumé.md", "note résumé"],
  ["Re\u0301sume\u0301.md", "note résumé"],
])("prefers %s to a cleaned name for %s", async (title, query) => {
  const ctx = context();
  ctx.files = ["Q1 Budget.md", "Resume.md", title].map((path) => ({ kind: "file" as const, path }));
  picker(ctx, {});
  await screen.findByText("Items");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: query } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: title });
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
});

it("keeps creation shortcuts out of Find and widget replacement", async () => {
  for (const mode of [{ search: true }, { relink: true }]) {
    picker(context(), mode);
    await screen.findByText("Items");
    if ("relink" in mode) expect(screen.getByText("Note")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Browser" })).toBeNull();
    for (const value of ["notes", "calendar", "website", "plan.md"]) {
      fireEvent.change(screen.getByRole("textbox"), { target: { value } });
      expect(await screen.findByText("No matches")).toBeTruthy();
    }
    cleanup();
  }
});

it("places an existing note before offering a new Markdown file in search", async () => {
  const ctx = context();
  const path = "Shop/Market notes.md";
  ctx.files = [{ path, kind: "file" }];
  picker(ctx, {});
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "note" } });
  await screen.findByRole("button", { name: /^Add Market notes/ });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByText("Market notes.md").closest("button"));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByText("Note").closest("button"));
  input.focus();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path });
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
});

it("waits for a delayed match before Enter and keeps Room after it", async () => {
  const sites = deferred<Awaited<ReturnType<typeof api.listSites>>>();
  api.listSites.mockReturnValueOnce(sites.promise);
  const { ctx } = picker();
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "room" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).not.toHaveBeenCalled();
  sites.resolve({
    sites: [
      {
        root: "rooms",
        authority: { kind: "workspace" },
        title: "Room bookings",
        sourceFiles: ["rooms/app.publish.json"],
      },
    ],
  });
  await screen.findByRole("button", { name: /^Add Room bookings/ });
  expect(screen.getByRole("button", { name: "Room" })).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith({ kind: "app", path: "rooms" });
});

it("uses the current search to place an app by keyboard", async () => {
  const { ctx } = picker();
  await screen.findByText("Place order");
  const input = screen.getByRole("textbox");
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "place" } });
  // Enter must not also click the launcher when the picker gives it focus back.
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  expect(ctx.open).toHaveBeenCalledWith({ kind: "app", path: "orders" });
});

it("prefers the only readable choice for a board and the one readable date for a calendar", async () => {
  const { ctx } = picker();
  await screen.findByText("Items");
  fireEvent.click(screen.getByRole("button", { name: "Board" }));
  fireEvent.click(screen.getByText("Items"));
  expect(screen.queryByText("Internal")).toBeNull();
  expect(ctx.open).toHaveBeenCalledWith(
    expect.objectContaining({ tableId: "item", view: { kind: "board", field: "status" } }),
  );
  cleanup();
  const calendar = picker();
  await screen.findByText("Items");
  fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
  fireEvent.click(screen.getByText("Items"));
  expect(calendar.ctx.open).toHaveBeenCalledWith(
    expect.objectContaining({ tableId: "item", view: { kind: "calendar", field: "due" } }),
  );
});

it("lets a person choose when several choice fields are readable", async () => {
  const fields = ["Stage", "Priority"].map((name) => ({
    name,
    fieldId: name,
    type: "select",
    options: ["One", "Two"],
  }));
  api.dataset.mockResolvedValueOnce({
    kind: "list",
    nextCursor: null,
    datasets: [
      {
        datasetId: "a",
        datasetPath: "Work/dataset.json",
        name: "Work",
        operations: [
          { kind: "read", readOnly: true, tableId: "task", fieldIds: ["Stage", "Priority"] },
        ],
        tables: [{ tableId: "task", name: "Tasks", fields }],
      },
    ],
  });
  const { ctx } = picker();
  await screen.findByText("Tasks");
  const input = screen.getByLabelText("Search library");
  fireEvent.change(input, { target: { value: "Tasks board" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText("Priority")).toBeTruthy();
  expect(screen.queryByText("Note")).toBeNull();
  fireEvent.click(screen.getByLabelText("Back"));
  const restored = screen.getByLabelText<HTMLInputElement>("Search library");
  expect(restored.value).toBe("Tasks board");
  fireEvent.keyDown(restored, { key: "Enter" });
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Priority"));
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ view: { kind: "board", field: "Priority" } }),
  );
});

it("keeps browsing in Files, skips cancelled folders and previews before adding", async () => {
  const { ctx } = picker();
  await screen.findByText("Place order");
  expect(screen.queryByText("New folder")).toBeNull();
  fireEvent.click(screen.getByText("Files"));
  fireEvent.click(screen.getByText("New folder"));
  fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "Ignore me" } });
  fireEvent.click(screen.getByText("Cancel"));
  expect(api.createWorkspaceFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Print fair"));
  expect(screen.queryByText("canvas.dohc.json")).toBeNull();
  expect(screen.queryByText("canvas.background.svg")).toBeNull();
  fireEvent.click(screen.getByLabelText("Preview flyer.pdf"));
  expect(screen.getByText("Viewing " + folder + "/flyer.pdf")).toBeTruthy();
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Add to canvas" }));
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: folder + "/flyer.pdf" });
});

it("distinguishes a canvas folder from a same-named home folder in Files", async () => {
  const ctx = context();
  ctx.folders = [...ctx.folders, "Print fair"];
  ctx.files = [...ctx.files, { path: "Print fair/Briefing.md", kind: "file" }];
  picker(ctx);
  await screen.findByText("Place order");
  fireEvent.click(screen.getByText("Files"));
  const canvas = screen.getByRole("button", { name: "Print fair, Current canvas folder" });
  const home = screen.getByRole("button", { name: "Print fair, Home folder" });
  expect(within(canvas).getByText("Current canvas folder")).toBeTruthy();
  expect(within(home).getByText("Home folder")).toBeTruthy();
  expect(screen.getByRole("button", { name: "orders" })).toBeTruthy();
  fireEvent.click(home);
  fireEvent.click(screen.getByRole("button", { name: "Add Briefing.md, file, Print fair" }));
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: "Print fair/Briefing.md" });
});

it("identifies current and deleted canvases even when several have the same name", async () => {
  const ctx = context();
  const roots = ["old", "first", folder, "second"];
  ctx.canvasTitles = new Map(roots.map((path) => [path, "Print fair"]));
  ctx.folders = [...roots, ...roots.map((path) => path + "/Final")];
  picker(ctx, { deletedFolders: new Set(["old"]) });
  await screen.findByText("Place order");
  fireEvent.click(screen.getByText("Files"));
  for (const place of ["Current canvas", "Deleted canvas", "1 · Canvas", "2 · Canvas"]) {
    expect(screen.getByRole("button", { name: "Print fair, " + place + " folder" })).toBeTruthy();
  }
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "final" } });
  for (const place of ["Current canvas", "Deleted canvas", "1 · Canvas", "2 · Canvas"]) {
    expect(screen.getByRole("button", { name: "Final, " + place + " · Print fair" })).toBeTruthy();
  }
  expect(screen.getByRole("dialog").textContent).not.toContain(folder);
});

it("shows the parent of each duplicate folder until the filter narrows it to one", async () => {
  const ctx = context();
  ctx.folders = [
    folder,
    "Print fair",
    "Orders",
    "Print fair/Final",
    folder + "/Final",
    "Orders/Final",
  ];
  picker(ctx);
  await screen.findByText("Place order");
  fireEvent.click(screen.getByText("Files"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "final" } });
  for (const place of ["Current canvas · Print fair", "In Print fair", "In Orders"]) {
    expect(
      within(screen.getByRole("button", { name: "Final, " + place })).getByText(place),
    ).toBeTruthy();
  }
  expect(screen.getByRole("dialog").textContent).not.toContain(folder);
  fireEvent.change(input, { target: { value: "Orders/Final" } });
  expect(screen.getByRole("button", { name: "Final" }).textContent).toBe("Final");
});

it("creates a Markdown file without replacing an existing file or folder", async () => {
  const ctx = context();
  api.createWorkspaceFile.mockRejectedValueOnce(
    Object.assign(new Error("Taken"), { code: "EEXIST" }),
  );
  const path = folder + "/untitled.md";
  ctx.folders = [...ctx.folders, folder + "/Untitled 2.md"];
  ctx.files = [...ctx.files, { path, kind: "file" }];
  const { close } = picker(ctx, {});
  fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "markdown" } });
  fireEvent.click(screen.getByText("Note"));
  await waitFor(() =>
    expect(ctx.open).toHaveBeenCalledWith(
      {
        kind: "file",
        path: folder + "/Untitled 4.md",
      },
      undefined,
      "edit",
      expect.anything(),
    ),
  );
  expect(api.createWorkspaceFile).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ relativePath: folder + "/Untitled 3.md" }),
  );
  expect(api.createWorkspaceFile).toHaveBeenCalledWith({
    workspaceId: "home",
    relativePath: folder + "/Untitled 4.md",
    initialText: "",
    exclusive: true,
  });
  expect(close).toHaveBeenCalledOnce();
});

it("dismisses on Escape without placing anything", async () => {
  const { ctx, close } = picker();
  await screen.findByText("Place order");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(ctx.open).not.toHaveBeenCalled();
});

it("Find distinguishes each saved view of a list and leaves a click inert during lookup", async () => {
  const ctx = context();
  const request = deferred<unknown>();
  api.describeWorkReferences.mockReturnValueOnce(request.promise);
  const reference = "a".repeat(43);
  function canvas(title: string, kind: "board" | "calendar") {
    const layout = newCanvas(title);
    layout.cards.push({
      reference,
      id: crypto.randomUUID(),
      view: { kind, field: crypto.randomUUID(), search: "Blue" },
      z: 1,
      bounds: { x: 0, y: 0, width: 400, height: 400 },
    });
    return layout;
  }
  const shop = canvas("Shop", "board");
  const fair = canvas("Fair", "calendar");
  const jump = vi.fn();
  picker(ctx, { search: true, findCanvases: [shop, fair], onOpenWidget: jump });
  await screen.findByText("Items");
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Items" } });
  fireEvent.click(screen.getByText("Items"));
  expect(screen.queryByRole("button", { name: "Add to canvas" })).toBeNull();
  expect(ctx.open).not.toHaveBeenCalled();
  expect(jump).not.toHaveBeenCalled();
  request.resolve({
    links: [
      {
        reference,
        open: {
          to: "data",
          datasetPath: "orders/dataset.json",
          datasetId: "stock",
          tableId: "item",
        },
      },
    ],
  });
  await screen.findByText("Board · Shop");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(jump).toHaveBeenCalledWith(
    expect.objectContaining({ canvas: shop.id, card: shop.cards[0]!.id }),
  );
  fireEvent.click(screen.getByText("Calendar · Fair"));
  expect(jump).toHaveBeenLastCalledWith(
    expect.objectContaining({ canvas: fair.id, card: fair.cards[0]!.id }),
  );
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Add Items from Fair to this canvas" }));
  expect(ctx.open).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "table",
      view: expect.objectContaining({ kind: "calendar", search: "Blue" }),
    }),
  );
});

it("Find previews an unplaced app or list and adds only on request", async () => {
  const ctx = context();
  picker(ctx, { search: true });
  await screen.findByText("Items");
  for (const title of ["Place order", "Items"]) {
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: title } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(ctx.open).not.toHaveBeenCalled();
    if (title === "Items") {
      expect(screen.getByText(/Status · Due/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Add to canvas" }));
      expect(ctx.open).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "table", tableId: "item" }),
      );
    } else {
      fireEvent.click(screen.getByLabelText("Back"));
      expect(screen.getByRole("textbox")).toHaveProperty("value", title);
    }
  }
});

it("groups implementation files while keeping direct filename matches and ordinary notes", async () => {
  const ctx = context();
  ctx.files = [
    ...ctx.files,
    ...["dataset.json", "schema.sql", "operations.js", "app.publish.json"].map((name) => ({
      kind: "file" as const,
      path: "orders/" + name,
    })),
  ];
  picker(ctx, {});
  await screen.findByText("Items");
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "orders" } });
  expect(screen.queryByText("dataset.json")).toBeNull();
  expect(screen.getByText("intro.md")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Show source files/ }));
  expect(screen.getByText("operations.js")).toBeTruthy();
  fireEvent.change(input, { target: { value: "schema.sql" } });
  expect(screen.getByText("schema.sql")).toBeTruthy();
});

it("groups content-only source matches even when the parent name does not match", async () => {
  const ctx = context();
  ctx.files = [...ctx.files, { path: "orders/dataset.json", kind: "file" }];
  api.searchWorkspace.mockImplementationOnce(
    answers([
      {
        path: "orders/dataset.json",
        preview: "Doing",
        line: 1,
        column: 1,
        matchStart: 0,
        matchEnd: 5,
      },
    ]),
  );
  picker(ctx, { search: true });
  await screen.findByText("Items");
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Doing" } });
  await waitFor(() => expect(api.searchWorkspace).toHaveBeenCalled());
  expect(screen.queryByText("dataset.json")).toBeNull();
  expect(screen.queryByText("No matches")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: /Show source files/ }));
  expect(screen.getByText("dataset.json")).toBeTruthy();
});

it.each(["---", "🌱"])("searches files for %s without requesting a word search", async (value) => {
  const ctx = context();
  ctx.files = [{ kind: "file", path: value + ".md" }];
  picker(ctx, { search: true, onOpenConversation: vi.fn() });
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
  await waitFor(() => expect(api.searchWorkspace).toHaveBeenCalled());
  expect(screen.getByText(value + ".md")).toBeTruthy();
  expect(api.workspaceSearch).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("searches again after a Room is restored without changing the search words", async () => {
  const ctx = context();
  const layout = { ...newCanvas("Restored"), roomId: "restored-room" };
  const view = (restored: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd
        ctx={ctx}
        search
        close={vi.fn()}
        findCanvases={restored ? [layout] : []}
        deletedFolders={new Set(restored ? [] : ["gone"])}
        onOpenConversation={vi.fn()}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(view(false));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "marigolds" } });
  await screen.findByText("No matches");
  expect(api.workspaceSearch).toHaveBeenCalledWith(
    expect.objectContaining({ channelWireIds: [], excludedRoots: ["gone"] }),
  );
  api.workspaceSearch.mockResolvedValueOnce({
    complete: true,
    results: [
      { kind: "chat", channelWireId: "restored-room", threadId: "t", snippet: "Plant marigolds" },
    ],
  });
  rerender(view(true));
  await screen.findByText("Plant marigolds");
  expect(api.workspaceSearch).toHaveBeenLastCalledWith(
    expect.objectContaining({ channelWireIds: ["restored-room"], excludedRoots: [] }),
  );
});

it("opens only Rooms on known canvases, comments on visible files and listed records", async () => {
  const ctx = context();
  const layout = { ...newCanvas("Spring fair"), roomId: "fair-room" };
  const open = vi.fn();
  const hit = {
    kind: "chat",
    title: "Spring plan",
    snippet: "Order marigolds on Thursday",
    threadId: "thread",
    messageId: "post",
  };
  api.workspaceSearch.mockResolvedValueOnce({
    complete: true,
    results: [
      { ...hit, id: "1", channelWireId: "fair-room" },
      { ...hit, id: "2", channelWireId: "deleted-room", snippet: "Private Room" },
      {
        ...hit,
        id: "3",
        linkedFilePath: "orders/intro.md",
        threadId: "comment",
        messageId: "reply",
        snippet: "Check marigolds",
      },
      { ...hit, id: "4", linkedFilePath: "gone/intro.md", snippet: "Deleted comment" },
      { ...hit, id: "5", linkedFilePath: "unlisted.md", snippet: "Unlisted comment" },
      {
        kind: "record",
        id: "6",
        title: "order.md",
        matchedFields: [{ name: "Name", value: "White marigolds" }],
        path: "orders/order.md",
        snippet: "For the fair",
      },
      {
        kind: "record",
        id: "7",
        title: "Deleted record",
        path: "gone/intro.md",
        snippet: "For the fair",
      },
    ],
  });
  ctx.files = [
    ...ctx.files,
    { kind: "file", path: "orders/order.md" },
    { kind: "file", path: "gone/intro.md" },
  ];
  picker(ctx, {
    search: true,
    findCanvases: [layout],
    onOpenConversation: open,
    deletedFolders: new Set(["gone"]),
    preview: filePreview,
  });
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "marigolds" } });
  await screen.findByText("Order marigolds on Thursday");
  expect(
    screen.queryByText(/Private Room|Deleted comment|Unlisted comment|Deleted record/),
  ).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(open).toHaveBeenCalledWith({ thread: "thread", message: "post", room: "fair-room" });
  fireEvent.click(screen.getByText("Check marigolds"));
  expect(open).toHaveBeenLastCalledWith({ thread: "comment", message: "reply", room: undefined });
  fireEvent.click(screen.getByText("White marigolds"));
  expect(screen.getByText("Viewing orders/order.md")).toBeTruthy();
  expect(ctx.open).not.toHaveBeenCalled();
});

it("updates a search that finished before the note was saved, without typing again", async () => {
  const ctx = context();
  picker(ctx, { search: true });
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "awning" } });
  await screen.findByText("No matches");
  api.searchWorkspace.mockImplementationOnce(
    answers([
      {
        path: "orders/intro.md",
        preview: "Blue awning",
        matchStart: 5,
        matchEnd: 11,
        line: 1,
        column: 6,
      },
    ]),
  );
  const notify = api.onWorkspaceActivity.mock.calls.at(-1)![0];
  notify({ workspaceId: "home", paths: ["orders/intro.md"] });
  notify({ workspaceId: "home", paths: ["orders/intro.md"] });
  await screen.findByText("Blue awning");
  expect(api.searchWorkspace).toHaveBeenCalledTimes(2);
  expect(ctx.open).not.toHaveBeenCalled();
});

it("uses only the current Find excerpt for a listed file outside deleted canvases", async () => {
  api.searchWorkspace
    .mockResolvedValueOnce({ status: "accepted" })
    .mockResolvedValueOnce({ status: "accepted" });
  const ctx = context();
  ctx.files = [
    ...ctx.files,
    { kind: "file", path: "Untitled.md" },
    { kind: "file", path: "gone/private.md" },
  ];
  picker(ctx, { search: true, deletedFolders: new Set(["gone"]), preview: filePreview });
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "old" } });
  await waitFor(() => expect(api.searchWorkspace).toHaveBeenCalledTimes(1));
  fireEvent.change(input, { target: { value: "awning" } });
  await waitFor(() => expect(api.searchWorkspace).toHaveBeenCalledTimes(2));
  expect(api.cancelWorkspaceSearch).toHaveBeenCalledTimes(1);
  const send = api.onSearchResults.mock.calls[1]![0];
  const batch = (n: number, preview: string) =>
    send({
      searchId: api.searchWorkspace.mock.calls[n]![0].searchId,
      done: true,
      limitHit: false,
      entries: ["Untitled.md", "gone/private.md", "missing.md"].map((path) => ({
        path,
        line: 1,
        column: 1,
        matchStart: 0,
        matchEnd: 3,
        preview,
      })),
    });
  batch(0, "old result");
  batch(1, "Blue awning for Saturday");
  await screen.findByText("Blue awning for Saturday");
  expect(screen.queryByText("old result")).toBeNull();
  expect(screen.queryByText("private.md")).toBeNull();
  expect(screen.queryByText("missing.md")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText("Viewing Untitled.md")).toBeTruthy();
  expect(ctx.open).not.toHaveBeenCalled();
});

// Search over the given files, whose text search answers only when a test says so.
function slowTextSearch(paths: string[]) {
  api.searchWorkspace.mockResolvedValue({ status: "accepted" });
  const files = paths.map((path) => ({ kind: "file" as const, path }));
  const search = (workspaceId = "home") => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasAdd
        ctx={{ ...context(), workspaceId, files }}
        search
        close={vi.fn()}
        preview={(path, at) => <p>{`Viewing ${path} at ${at?.line}`}</p>}
      />
    </WorkspaceSessionProvider>
  );
  const shown = render(search());
  const type = (value: string) =>
    fireEvent.change(screen.getByRole("textbox"), { target: { value } });
  const enter = () => fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  const answer = async (times: number, lines: Record<string, [string, number]>) => {
    await waitFor(() => expect(api.searchWorkspace).toHaveBeenCalledTimes(times));
    const { searchId } = api.searchWorkspace.mock.calls.at(-1)![0];
    const entries = Object.entries(lines).map(([path, [preview, line]]) => ({
      path,
      preview,
      line,
      column: 1,
      matchStart: 0,
      matchEnd: 1,
    }));
    await act(async () =>
      api.onSearchResults.mock.calls.at(-1)![0]({
        searchId,
        done: true,
        limitHit: false,
        entries,
      }),
    );
  };
  return { search, shown, type, enter, answer };
}

it("keeps text matches that still hold the longer words, but not for Enter", async () => {
  const { type, enter, answer, shown, search } = slowTextSearch(["intro.md", "a.md", "b.md"]);
  type("int");
  await answer(1, { "a.md": ["Paint the Intro sign", 3], "b.md": ["Print more labels", 1] });
  expect(screen.getByText("Print more labels")).toBeTruthy();
  // What the last search found answers for the longer word, below the names.
  type("intro");
  expect(screen.queryByText("Print more labels")).toBeNull();
  expect(
    [...document.querySelectorAll(".cv-add-entry")].map((row) => row.getAttribute("title")),
  ).toEqual(["intro.md", "a.md"]);
  // A record or conversation could still come first.
  type("intro s");
  enter();
  expect(screen.queryByText(/^Viewing/)).toBeNull();
  expect(screen.getByText("Paint the Intro sign")).toBeTruthy();
  // Another home may hold a file at the same path.
  shown.rerender(search("other"));
  expect(screen.queryByText("Paint the Intro sign")).toBeNull();
  shown.unmount();

  // Emptying the box or a search that fails or finds nothing also ends them for good.
  const last = slowTextSearch(["a.md"]);
  const find = async (times: number) => {
    last.type("intro");
    await last.answer(times, { "a.md": ["Paint the Intro sign", 3] });
    expect(screen.getByText("Paint the Intro sign")).toBeTruthy();
  };
  const gone = () => {
    last.type("intro si");
    expect(screen.queryByText("Paint the Intro sign")).toBeNull();
  };
  await find(2);
  last.type("");
  gone();
  await find(3);
  api.searchWorkspace.mockRejectedValueOnce(new Error("offline"));
  last.type("intro s");
  expect(screen.getByText("Paint the Intro sign")).toBeTruthy();
  await screen.findByRole("button", { name: "Try again" });
  gone();
  await find(5);
  last.type("intro s");
  await last.answer(6, {});
  gone();
  // So does a failed refresh of the same words, even while it is tried again.
  await find(7);
  api.searchWorkspace.mockRejectedValueOnce(new Error("offline"));
  api.onWorkspaceActivity.mock.calls.at(-1)![0]({ workspaceId: "home", paths: ["a.md"] });
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  gone();
  // A click opens the one on screen, at its own line.
  await find(10);
  last.type("intro s");
  fireEvent.click(screen.getByText("Paint the Intro sign"));
  expect(screen.getByText("Viewing a.md at 3")).toBeTruthy();
});

it("says a search waits while a new home's files are recorded, then finishes it by itself", async () => {
  picker(context(), { search: true });
  api.searchWorkspace.mockResolvedValueOnce({ status: "refused" });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "zebra" } });
  expect(
    await screen.findByText(
      "dohc is still reading this home’s files. This search finishes by itself.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByText("No matches")).toBeNull();
  api.onWorkspaceActivity.mock.calls.at(-1)![0]({ workspaceId: "home" });
  expect(await screen.findByText("No matches")).toBeTruthy();
  expect(screen.queryByText(/This search finishes by itself/)).toBeNull();
});

it("says the lists wait while a new home's files are recorded, then shows them by itself", async () => {
  const updating = new Error(
    "DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
  );
  api.dataset.mockRejectedValue(updating);
  const ctx = context();
  const sheet = (revision: number) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={{ ...ctx, revision }} close={vi.fn()} />
    </WorkspaceSessionProvider>
  );
  const view = render(sheet(1));
  fireEvent.click(screen.getByRole("button", { name: "Table" }));
  expect(
    await screen.findByText(
      "dohc is still reading this home’s files. This list finishes by itself.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  api.dataset.mockImplementation(listed);
  view.rerender(sheet(2));
  expect(await screen.findByText("Items")).toBeTruthy();
  expect(screen.queryByText(/finishes by itself/)).toBeNull();
});

it("says a search waits when only its widgets' places are still unread", async () => {
  api.describeWorkReferences.mockRejectedValueOnce(
    new Error("DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again."),
  );
  const layout = newCanvas("Print fair");
  layout.cards = [
    { id: "card", reference: "a".repeat(43), z: 0, bounds: { x: 0, y: 0, width: 1, height: 1 } },
  ];
  const ctx = context();
  const sheet = (revision: number) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={{ ...ctx, revision }} search findCanvases={[layout]} close={vi.fn()} />
    </WorkspaceSessionProvider>
  );
  const view = render(sheet(1));
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "zebra" } });
    const waits = "dohc is still reading this home’s files. This search finishes by itself.";
    expect(await screen.findByText(waits)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.queryByText("No matches")).toBeNull();
    expect(screen.queryByText(/Some canvas locations couldn’t load/)).toBeNull();
    const places = deferred<{ links: [] }>();
    api.describeWorkReferences.mockReturnValueOnce(places.promise);
    view.rerender(sheet(2));
    await waitFor(() => expect(screen.queryByText(waits)).toBeNull());
    expect(screen.queryByText("No matches")).toBeNull();
    places.resolve({ links: [] });
    expect(await screen.findByText("No matches")).toBeTruthy();
    expect(screen.queryByText(waits)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("opens a path match with Enter while a kept text match is above it", async () => {
  const { type, enter, answer } = slowTextSearch(["a.md", "orders/app.publish.json"]);
  await screen.findByText("Place order");
  type("orders/app");
  await answer(1, { "a.md": ["See orders/app.publish.json", 1] });
  type("orders/app.p");
  fireEvent.click(screen.getByRole("button", { name: /Show source files/ }));
  expect(document.querySelector(".cv-add-entry")?.textContent).toContain("See orders/app");
  enter();
  expect(screen.getByText(/^Viewing orders\/app.publish.json/)).toBeTruthy();
});

const shopId = "0b6f1f4e-2a3c-4d5e-8f90-123456789abc";
const shopFolder = canvasFolder(shopId);
function searchWithShop(ctx: CanvasContext, deletedFolders?: ReadonlySet<string>) {
  const findCanvases = [newCanvas(ctx.title, fairId), newCanvas("Shop", shopId)];
  ctx.canvasTitles = new Map(findCanvases.map(({ id, title }) => [canvasFolder(id), title]));
  const jump = vi.fn();
  picker(ctx, {
    search: true,
    findCanvases,
    onOpenCanvas: jump,
    deletedFolders,
    preview: filePreview,
  });
  return jump;
}

it("searches across folders, previews files and jumps to a canvas from the same sheet", async () => {
  const ctx = context();
  const jump = searchWithShop(ctx);
  await screen.findByText("Items");
  const input = screen.getByRole("textbox");
  expect(document.activeElement).toBe(input);
  expect(screen.getByText("intro.md")).toBeTruthy();
  fireEvent.change(input, { target: { value: "intro" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText("Viewing orders/intro.md")).toBeTruthy();
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("Back"));
  fireEvent.click(screen.getByLabelText("Clear search"));
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowDown" });
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toContain("Shop");
  fireEvent.click(document.activeElement!);
  expect(jump).toHaveBeenCalledWith(shopFolder);
});

it("searches files by their canvas's current name and keeps Files search inside the open folder", async () => {
  const market = "canvas-0b6f1f4e-2a3c-4d5e-8f90-123456789abc";
  const ctx = context();
  ctx.canvasTitles = new Map([
    [folder, ctx.title],
    [market, "Market"],
  ]);
  ctx.files = [
    ...ctx.files,
    { path: market + "/canvas.dohc.json", kind: "file" },
    { path: market + "/receipts.md", kind: "file" },
    { path: "orders/fair-notes.md", kind: "file" },
    { path: "top.md", kind: "file" },
  ];
  const sheet = (next: CanvasContext) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={next} close={vi.fn()} preview={(path) => <p>Viewing {path}</p>} />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(sheet(ctx));
  await screen.findByText("Place order");
  // Without a search, the Library offers this canvas's files and loose ones only.
  expect(screen.getByText("flyer.pdf")).toBeTruthy();
  expect(screen.getByText("top.md")).toBeTruthy();
  expect(screen.queryByText("receipts.md")).toBeNull();
  expect(screen.queryByText("fair-notes.md")).toBeNull();
  expect(screen.queryByText("canvas.dohc.json")).toBeNull();
  const search = screen.getByLabelText("Search library");
  fireEvent.change(search, { target: { value: "market" } });
  expect(screen.getByText("receipts.md")).toBeTruthy();
  expect(screen.queryByText("flyer.pdf")).toBeNull();
  fireEvent.change(search, { target: { value: "PRINT fair" } });
  expect(screen.getByText("flyer.pdf")).toBeTruthy();
  expect(screen.queryByText("receipts.md")).toBeNull();
  // Renaming the canvas changes what its files answer to.
  rerender(
    sheet({
      ...ctx,
      canvasTitles: new Map([
        [folder, ctx.title],
        [market, "Bazaar"],
      ]),
    }),
  );
  fireEvent.change(search, { target: { value: "market" } });
  expect(screen.queryByText("receipts.md")).toBeNull();
  fireEvent.change(search, { target: { value: "bazaar" } });
  expect(screen.getByText("receipts.md")).toBeTruthy();
  fireEvent.click(screen.getByText("Files"));
  fireEvent.click(screen.getByText("orders"));
  expect(screen.getByText("fair-notes.md")).toBeTruthy();
  expect(screen.queryByText("flyer.pdf")).toBeNull();
  const files = screen.getByRole("textbox");
  fireEvent.change(files, { target: { value: "fair" } });
  expect(screen.getByText("fair-notes.md")).toBeTruthy();
  expect(screen.queryByText("flyer.pdf")).toBeNull();
  fireEvent.change(files, { target: { value: "receipts" } });
  expect(screen.queryByText("receipts.md")).toBeNull();
});

it("finds accented names however they are spelled, with or without the accent", async () => {
  const ctx = context();
  // "Café" as older Mac disks and Mac-made zips spell it: e plus a combining accent.
  ctx.files = [
    ...ctx.files,
    { path: "orders/Cafe\u0301.md", kind: "file" },
    { path: "orders/Cr\u00e8me.md", kind: "file" },
  ];
  picker(ctx, { search: true, preview: filePreview });
  await screen.findByText("Items");
  const input = screen.getByRole("textbox");
  for (const typed of ["caf\u00e9", "cafe", "CAFE\u0301"]) {
    fireEvent.change(input, { target: { value: typed } });
    expect(screen.getByText("Cafe\u0301.md")).toBeTruthy();
    expect(screen.queryByText("Cr\u00e8me.md")).toBeNull();
  }
  for (const typed of ["creme", "cr\u00e8me", "cre\u0300me"]) {
    fireEvent.change(input, { target: { value: typed } });
    expect(screen.getByText("Cr\u00e8me.md")).toBeTruthy();
  }
});

it("keeps Add to canvas and its search open during and after a sidebar import", async () => {
  const work = deferred<ImportWorkspaceFilesResult>();
  api.importWorkspaceFiles.mockReturnValueOnce(work.promise);
  const { ctx, close } = picker();
  close.mockImplementation(cleanup);
  await screen.findByText("Place order");
  fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "flyer" } });
  fireEvent.click(screen.getByRole("button", { name: "Import files" }));
  expect(screen.getByDisplayValue("flyer")).toBeTruthy();
  work.resolve({ imported: [folder + "/receipt.xls"], skipped: 0 });
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(screen.getByDisplayValue("flyer")).toBeTruthy();
});

it("copies from the device to the original canvas even after the sheet closes", async () => {
  const work = deferred<ImportWorkspaceFilesResult>();
  api.importWorkspaceFiles.mockReturnValueOnce(work.promise);
  const { ctx, close } = picker();
  await screen.findByText("Place order");
  fireEvent.click(screen.getByRole("button", { name: "Import files" }));
  expect(close).not.toHaveBeenCalled();
  expect(api.importWorkspaceFiles).toHaveBeenCalledWith({
    workspaceId: "home",
    targetDir: folder,
    canvas: true,
  });
  cleanup();
  work.resolve({ imported: [folder + "/receipt.xls"], skipped: 0 });
  await waitFor(() =>
    expect(ctx.open).toHaveBeenCalledWith(
      [{ kind: "file", path: folder + "/receipt.xls" }],
      undefined,
    ),
  );
});

it("keeps successful copies and explains each failure in a mixed drop", async () => {
  const ctx = context();
  api.importWorkspaceFiles.mockResolvedValueOnce({
    imported: [folder + "/a (1).txt", folder + "/b.unknown"],
    skipped: 1,
    skippedSources: [{ path: "c", reason: "link" }],
    interrupted: true,
    stop: { file: "d", code: "EACCES" },
  });
  await importCanvasFiles(
    ctx,
    ["a.txt", "b.unknown", "c", "d", "virtual"].map((name) => new File([], name)),
    { x: -20, y: 4 },
  );
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith(
    [
      { kind: "file", path: folder + "/a (1).txt" },
      { kind: "file", path: folder + "/b.unknown" },
    ],
    { x: -20, y: 4 },
  );
  expect(ctx.report).toHaveBeenCalledWith(
    expect.stringMatching(/virtual.*permission.*d.*c is a link/),
  );
  expect(ctx.refresh).toHaveBeenCalledOnce();
});

it("shakes for a file dohc left out, and not for a large one the person did", async () => {
  const ctx = context();
  const declined = { path: "a.mov", reason: "large-declined" } as const;
  api.importWorkspaceFiles.mockResolvedValueOnce({
    imported: [],
    skipped: 1,
    skippedSources: [declined],
  });
  await importCanvasFiles(ctx);
  expect(ctx.report).toHaveBeenCalledOnce();
  expect(ctx.refuseAdd).not.toHaveBeenCalled();
  api.importWorkspaceFiles.mockResolvedValueOnce({
    imported: [],
    skipped: 2,
    skippedSources: [declined, { path: "c", reason: "link" }],
  });
  await importCanvasFiles(ctx);
  expect(ctx.refuseAdd).toHaveBeenCalledOnce();
});

it("does nothing when the native picker is cancelled", async () => {
  const ctx = context();
  api.importWorkspaceFiles.mockResolvedValueOnce({ imported: [], skipped: 0 });
  await importCanvasFiles(ctx);
  expect(ctx.refresh).not.toHaveBeenCalled();
  expect(ctx.report).not.toHaveBeenCalled();
  expect(ctx.open).not.toHaveBeenCalled();
});

it.each(["succeeds", "fails"])(
  "stays in the Library when a pending folder creation %s",
  async (outcome) => {
    const { ctx } = picker();
    await screen.findByText("Place order");
    fireEvent.click(screen.getByText("Files"));
    fireEvent.click(screen.getByText("New folder"));
    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "Orders" } });
    const pending = deferred<{ path: string }>();
    api.createWorkspaceFolder.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(api.createWorkspaceFolder).toHaveBeenCalledOnce();
    const library = screen.getByRole("button", { name: "Library" });
    fireEvent.click(library);
    expect(screen.queryByLabelText("Folder name")).toBeNull();

    if (outcome === "succeeds") {
      await act(async () => pending.resolve({ path: "Orders" }));
      expect(ctx.refresh).toHaveBeenCalledOnce();
      expect(ctx.report).not.toHaveBeenCalled();
    } else {
      const error = new Error("Folder unavailable");
      await act(async () => pending.reject(error));
      expect(ctx.report).toHaveBeenCalledWith("Could not create the folder.", error);
    }
    expect(library.getAttribute("aria-pressed")).toBe("true");
  },
);

it("cancels only the new folder on Escape and keeps the Library open", async () => {
  const { close } = picker();
  await screen.findByText("Place order");
  fireEvent.click(screen.getByText("Files"));
  fireEvent.click(screen.getByText("New folder"));
  fireEvent.keyDown(screen.getByLabelText("Folder name"), { key: "Escape" });
  expect(screen.queryByLabelText("Folder name")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(api.createWorkspaceFolder).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("returns from a Library preview to the same section and search", async () => {
  picker();
  await screen.findByText("Place order");
  fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "flyer" } });
  fireEvent.click(screen.getByLabelText("Preview flyer.pdf"));
  expect(screen.getByText("Viewing " + folder + "/flyer.pdf")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Back"));
  expect(screen.getByRole("button", { name: "Library" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("heading").textContent).toBe("Add to canvas");
  expect(screen.getByDisplayValue("flyer")).toBeTruthy();
});

it("keeps results in place while typing and while the workspace changes", async () => {
  const ctx = context();
  const view = (revision: number) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={{ ...ctx, revision }} close={vi.fn()} />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(view(1));
  const order = (await screen.findByText("Place order")).closest("button");
  const list = order!.closest(".cv-add-results")!;
  list.scrollTop = 240;
  fireEvent.change(screen.getByLabelText("Search library"), { target: { value: "place" } });
  expect(screen.getByText("Place order").closest("button")).toBe(order);
  expect(list.scrollTop).toBe(0);
  expect(api.listSites).toHaveBeenCalledOnce();
  rerender(view(2));
  expect(screen.getByText("Place order").closest("button")).toBe(order);
  expect(screen.queryByText("Loading…")).toBeNull();
  await waitFor(() => expect(api.listSites).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Place order").closest("button")).toBe(order);
});

it("opens nothing on Enter in an empty search and hides what a deleted canvas held", async () => {
  api.listSites.mockResolvedValueOnce({
    sites: [
      {
        root: "orders",
        authority: { kind: "workspace" },
        title: "Place order",
        sourceFiles: ["orders/app.publish.json"],
      },
      {
        root: shopFolder + "/expenses",
        authority: { kind: "workspace" },
        title: "Deleted expenses",
        sourceFiles: [shopFolder + "/expenses/app.publish.json"],
      },
    ],
  });
  const ctx = context();
  ctx.files = [...ctx.files, { path: shopFolder + "/receipts.md", kind: "file" }];
  const jump = searchWithShop(ctx, new Set([shopFolder]));
  await screen.findByText("Place order");
  await screen.findByText("Items");
  expect(screen.getByText("intro.md")).toBeTruthy();
  expect(screen.queryByText("Shop")).toBeNull();
  expect(screen.queryByText("receipts.md")).toBeNull();
  expect(screen.queryByText("Deleted expenses")).toBeNull();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  expect(jump).not.toHaveBeenCalled();
  expect(ctx.open).not.toHaveBeenCalled();
  expect(screen.queryByText(/^Viewing/)).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "receipts" } });
  expect(await screen.findByText("No matches")).toBeTruthy();
});

it("treats a path as deleted exactly when it is a deleted folder or inside one", () => {
  const reference = (gone: readonly string[], path: string) =>
    gone.some((g) => path === g || path.startsWith(`${g}/`));
  const deleted = ["canvas-shop", "notes/old", "a/b/c"];
  const paths = [
    "",
    "canvas-shop",
    "canvas-shop/receipts.md",
    "canvas-shop/expenses/app.publish.json",
    "canvas-shopper/receipts.md",
    "canvas-sho",
    "notes",
    "notes/old",
    "notes/old/2024/today.md",
    "notes/older/today.md",
    "a/b",
    "a/b/c",
    "a/b/c/d/e.md",
    "a/b/cd/e.md",
    "x/canvas-shop/receipts.md",
  ];
  for (const set of [undefined, new Set<string>(), new Set(deleted)])
    for (const path of paths)
      expect(insideFolders(set, path), `${path} in ${[...(set ?? [])]}`).toBe(
        reference([...(set ?? [])], path),
      );
});

it("lets someone check a pasted address before opening it", async () => {
  const ctx = context();
  const address = "https://example.org/March";
  picker(ctx, { initialSection: { address }, preview: () => null });
  expect(screen.getByLabelText<HTMLInputElement>("Web address").value).toBe(address);
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith({
    kind: "browser",
    url: address,
    profile: "default",
  });
});

it("opens a web page on this canvas from the Browser section, refusing what it can't open", async () => {
  const { ctx, close } = picker();
  fireEvent.click(screen.getByRole("button", { name: "Browser" }));
  const address = screen.getByLabelText("Web address");
  expect(address.getAttribute("placeholder")).toBe("example.com");
  expect(screen.getByRole("button", { name: "Open" })).toHaveProperty("disabled", true);
  fireEvent.change(address, { target: { value: "file:///C:/secret.txt" } });
  const shaken = recordShakes();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(shaken).toEqual([address]);
  expect(screen.getByRole("alert").textContent).toBe(
    "Use an address that starts with http:// or https://.",
  );
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.change(address, { target: { value: "localhost:3000/shop" } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Incognito" }));
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith({
    kind: "browser",
    url: "http://localhost:3000/shop",
    profile: "incognito",
  });
  expect(close).toHaveBeenCalledOnce();
});

it("opens a note Search found by its text at the matching line, placed or not", async () => {
  const ctx = context();
  api.searchWorkspace.mockImplementation(
    answers([
      {
        path: "orders/intro.md",
        preview: "Water the beans",
        line: 12,
        column: 1,
        matchStart: 10,
        matchEnd: 15,
      },
    ]),
  );
  const reference = "b".repeat(43);
  const shop = newCanvas("Shop");
  shop.cards.push({
    reference,
    id: crypto.randomUUID(),
    z: 1,
    bounds: { x: 0, y: 0, width: 400, height: 400 },
  });
  const preview = vi.fn(
    (path: string, _match?: { nonce: number }, _landed?: (nonce: number) => void) => (
      <p>Viewing {path}</p>
    ),
  );
  const jump = vi.fn();
  const view = (placed: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd
        ctx={ctx}
        search
        close={vi.fn()}
        findCanvases={placed ? [shop] : []}
        onOpenWidget={jump}
        preview={preview}
      />
    </WorkspaceSessionProvider>
  );
  const shown = render(view(false));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "beans" } });
  fireEvent.click(await screen.findByText("Water the beans"));
  await screen.findByText("Viewing orders/intro.md");
  expect(preview).toHaveBeenLastCalledWith(
    "orders/intro.md",
    expect.objectContaining({ path: "orders/intro.md", line: 12 }),
    expect.any(Function),
  );
  // Once it has landed, the preview is the file's own again: an HTML preview can leave its source.
  const [, match, landed] = preview.mock.lastCall!;
  act(() => landed!(match!.nonce));
  expect(preview).toHaveBeenLastCalledWith("orders/intro.md", undefined, undefined);
  // Adding it from the preview still lands the widget on the match.
  fireEvent.click(screen.getByRole("button", { name: "Add to canvas" }));
  expect(ctx.open).toHaveBeenLastCalledWith(
    { kind: "file", path: "orders/intro.md" },
    undefined,
    undefined,
    undefined,
    undefined,
    expect.objectContaining({ path: "orders/intro.md", line: 12 }),
  );
  shown.unmount();

  api.describeWorkReferences.mockResolvedValueOnce({
    links: [{ reference, open: { to: "file", path: "orders/intro.md" } }],
  });
  render(view(true));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "beans" } });
  fireEvent.click(await screen.findByText("Water the beans"));
  // Search carries the note's path, so the line survives a canvas this session has not opened.
  expect(jump).toHaveBeenCalledWith(
    expect.objectContaining({ canvas: shop.id }),
    expect.objectContaining({ path: "orders/intro.md", line: 12 }),
  );
});

type Read = { action?: string; input: { search: string; after?: unknown } };
async function searchTables(search: string, read: (input: Read) => Promise<unknown>) {
  api.dataset.mockImplementation(async (input) => {
    const asked = input as unknown as Read;
    if (asked.action === "cancelInvoke") return { kind: "cancelled" };
    return asked.action === "invoke" ? read(asked) : listed(input);
  });
  picker(context(), { search: true });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: search } });
}
const page = (rows: { id: string; status: string }[], nextCursor: unknown = null) => ({
  kind: "invoked",
  result: {
    rows: rows.map(({ id, status }) => ({ id, version: 1, values: { status } })),
    nextCursor,
  },
});

// Search whose conversations, records and tables answer only when a test says so.
// `placed` are what the fair's widgets open.
function slowMatches(placed: Record<string, string>[] = []) {
  const fair = { ...newCanvas("Spring fair"), roomId: "fair-room" };
  const links = placed.map((open, i) => ({ reference: String(i).repeat(43), open }));
  for (const { reference } of links)
    fair.cards.push({
      reference,
      id: crypto.randomUUID(),
      z: 1,
      bounds: { x: 0, y: 0, width: 400, height: 400 },
    });
  api.describeWorkReferences.mockResolvedValue({ links });
  const recalls: { done: (answer: unknown) => void; fail: (error: Error) => void }[] = [];
  api.workspaceSearch.mockImplementation(
    () => new Promise<never>((done, fail) => recalls.push({ done: done as never, fail })),
  );
  let reads: { id: unknown; table: string; search: string; done: (answer: unknown) => void }[] = [];
  let unlisted = "";
  api.dataset.mockImplementation(async (input) => {
    const asked = input as unknown as Read & { datasetPath: string; invocationId: string };
    const { datasetPath: table, invocationId: id } = asked;
    if (asked.action === "cancelInvoke") {
      reads = reads.filter((read) => read.id !== id);
      return { kind: "cancelled" };
    }
    if (asked.action === "invoke")
      return new Promise((done) => reads.push({ id, table, search: asked.input.search, done }));
    const answer = (await listed(input)) as { datasets: Record<string, unknown>[] };
    const [stock] = answer.datasets.filter(({ datasetId }) => datasetId === "stock");
    const other = { ...stock, datasetId: "other", datasetPath: "other/dataset.json" };
    return stock
      ? { ...answer, datasets: [stock, other].filter((each) => each.datasetId !== unlisted) }
      : answer;
  });
  const heard = new Set<(event: WorkspaceActivityEvent) => void>();
  api.onWorkspaceActivity.mockImplementation((listener) => {
    heard.add(listener);
    return () => void heard.delete(listener);
  });
  const ctx = context();
  ctx.files = [...ctx.files, { kind: "file", path: "orders/stall.md" }];
  const open = vi.fn();
  const close = vi.fn();
  const jump = vi.fn();
  type Shown = {
    workspaceId?: string;
    canvases?: (typeof fair)[];
    deleted?: string[];
    files?: CanvasContext["files"];
  };
  const search = ({
    workspaceId = "home",
    canvases = [fair],
    deleted = [],
    files = ctx.files,
  }: Shown = {}) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasAdd
        ctx={{ ...ctx, workspaceId, files }}
        search
        close={close}
        findCanvases={canvases}
        deletedFolders={new Set(deleted)}
        onOpenConversation={open}
        onOpenWidget={jump}
        preview={(path) => <p>Viewing {path}</p>}
      />
    </WorkspaceSessionProvider>
  );
  const view = render(search());
  const box = () => screen.getByRole("textbox");
  return {
    ctx,
    fair,
    open,
    close,
    jump,
    recalls,
    show: (shown?: Shown) => view.rerender(search(shown)),
    type: (value: string) => fireEvent.change(box(), { target: { value } }),
    press: (key: string) => fireEvent.keyDown(document.activeElement ?? box(), { key }),
    rows: () => [...document.querySelectorAll(".cv-add-entry")].map((row) => row.textContent),
    answer: async (times: number, results: unknown[] | Error) => {
      await waitFor(() => expect(recalls).toHaveLength(times));
      await act(async () =>
        results instanceof Error
          ? recalls.at(-1)!.fail(results)
          : recalls.at(-1)!.done({ complete: true, results }),
      );
    },
    answerTable: async (table: string, search: string, statuses: string[]) => {
      const asked = () => reads.findIndex((read) => read.table === table && read.search === search);
      await waitFor(() => expect(asked()).not.toBe(-1));
      await act(async () =>
        reads
          .splice(asked(), 1)[0]!
          .done(page(statuses.map((status, i) => ({ id: `${table}-${i}`, status })))),
      );
    },
    asked: (times: number) => waitFor(() => expect(recalls).toHaveLength(times)),
    changed: (event: WorkspaceActivityEvent) =>
      act(() => {
        for (const listener of heard) listener(event);
      }),
    tablesChanged: (
      on: Extract<keyof typeof api, `onCollection${string}` | "onAutomationRunsChanged">,
      event: { workspaceId: string; datasetId?: string },
    ) => act(() => api[on].mock.calls.at(-1)![0](event)),
    unlist: async (datasetId: string) => {
      unlisted = datasetId;
      ctx.revision += 1;
      await act(async () => view.rerender(search()));
    },
  };
}
const said = (thread: string, snippet: string) => ({
  kind: "chat",
  id: thread,
  title: "Spring plan",
  snippet,
  threadId: thread,
  messageId: "post",
  channelWireId: "fair-room",
});
const marigolds = [
  said("order", "Order marigolds on Thursday"),
  said("marrow", "Water the marrow"),
  {
    kind: "record",
    id: "stall",
    title: "Stall",
    path: "orders/stall.md",
    snippet: "White marigolds",
  },
];

it("searches past a stuck reply and keeps only the latest waiting words or refresh", async () => {
  vi.useFakeTimers();
  try {
    const { type, changed, recalls, rows } = slowMatches();
    const tick = () => act(() => vi.advanceTimersByTimeAsync(200));
    for (const words of ["mar", "mari", "marig", "marigold"]) {
      type(words);
      await tick();
    }
    expect(api.searchWorkspace).toHaveBeenCalledTimes(4);
    expect(api.workspaceSearch).toHaveBeenCalledTimes(2);
    // The first request stays stuck through typing, a failure and two refreshes.
    await act(async () => recalls[1]!.fail(new Error("offline")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.workspaceSearch).toHaveBeenCalledTimes(3);
    expect(api.workspaceSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: "marigold" }),
    );

    for (let i = 0; i < 2; i++) {
      changed({ workspaceId: "home", chatChanged: true, paths: [] });
      await tick();
    }
    expect(recalls).toHaveLength(3);
    await act(async () => recalls[2]!.done({ complete: true, results: marigolds }));
    expect(rows()).toEqual([]);
    expect(recalls).toHaveLength(4);
    await act(async () => recalls[3]!.done({ complete: true, results: [marigolds[0]] }));
    expect(rows()).toEqual([expect.stringContaining("Order marigolds")]);
    await act(async () => recalls[0]!.done({ complete: true, results: marigolds }));
    expect(rows()).toEqual([expect.stringContaining("Order marigolds")]);
  } finally {
    vi.useRealTimers();
  }
});

it("drops queued searches on a home change and keeps the new visit independent", async () => {
  vi.useFakeTimers();
  try {
    const { type, show, recalls, rows } = slowMatches();
    const tick = () => act(() => vi.advanceTimersByTimeAsync(200));
    type("ma");
    await tick();
    type("mar");
    await tick();
    type("mari");
    await tick();
    expect(recalls).toHaveLength(2);
    show({ workspaceId: "other" });
    show();
    await tick();
    expect(recalls).toHaveLength(3);
    type("marig");
    await tick();
    expect(recalls).toHaveLength(4);
    type("marigo");
    await tick();
    await act(async () => {
      recalls[0]!.done({ complete: true, results: marigolds });
      recalls[1]!.done({ complete: true, results: marigolds });
    });
    expect(rows()).toEqual([]);
    show({ canvases: [], deleted: ["gone"] });
    await tick();
    expect(recalls).toHaveLength(4);
    await act(async () => recalls[2]!.done({ complete: true, results: marigolds }));
    expect(rows()).toEqual([]);
    expect(recalls).toHaveLength(5);
    expect(api.workspaceSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: "marigo", channelWireIds: [], excludedRoots: ["gone"] }),
    );
    type("marigold");
    await tick();
    type("");
    await act(async () => {
      recalls[3]!.done({ complete: true, results: marigolds });
      recalls[4]!.done({ complete: true, results: marigolds });
    });
    expect(recalls).toHaveLength(5);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps conversations and records that still hold the longer words until the next answer", async () => {
  const { type, answer, rows, press, open, close } = slowMatches();
  type("mar");
  await answer(1, marigolds);
  expect(rows()).toEqual([
    expect.stringContaining("Order marigolds"),
    expect.stringContaining("Water the marrow"),
    expect.stringContaining("White marigolds"),
  ]);
  type("marig");
  expect(rows()).toEqual([
    expect.stringContaining("Order marigolds"),
    expect.stringContaining("White marigolds"),
  ]);
  // The arrow keys reach one, and it keeps the focus when the answer still has it.
  press("ArrowDown");
  press("ArrowDown");
  expect(document.activeElement?.textContent).toContain("White marigolds");
  await answer(2, [marigolds[2], marigolds[0]]);
  expect(document.activeElement?.textContent).toContain("White marigolds");
  expect(rows()[0]).toContain("White marigolds");
  // Enter opens the first one on screen, and never one that no longer matches.
  type("marigolds on");
  expect(rows()).toEqual([expect.stringContaining("Order marigolds")]);
  screen.getByRole("textbox").focus();
  press("Enter");
  expect(close).toHaveBeenCalledOnce();
  expect(open.mock.calls).toEqual([[{ thread: "order", message: "post", room: "fair-room" }]]);
  type("marigolds in");
  expect(rows()).toEqual([]);
  press("Enter");
  expect(open).toHaveBeenCalledOnce();
  // A name match still comes first.
  type("int");
  await answer(3, [said("intro", "Rewrite the intro")]);
  type("intro");
  expect(rows()).toEqual([
    expect.stringContaining("intro.md"),
    expect.stringContaining("Rewrite the intro"),
  ]);
  press("Enter");
  expect(screen.getByText("Viewing orders/intro.md")).toBeTruthy();
});

it("takes the keys back to the box when the kept row they had reached goes", async () => {
  const { type, answer, press, changed, open } = slowMatches();
  const box = screen.getByRole("textbox");
  type("mar");
  await answer(1, marigolds);
  type("marig");
  press("ArrowDown");
  press("ArrowDown");
  expect(document.activeElement?.textContent).toContain("White marigolds");
  await answer(2, [marigolds[0]]);
  expect(document.activeElement).toBe(box);
  press("ArrowDown");
  expect(document.activeElement?.textContent).toContain("Order marigolds");
  type("marigo");
  changed({ workspaceId: "home" });
  expect(document.activeElement).toBe(box);
  press("Enter");
  expect(open).not.toHaveBeenCalled();
  // Focus that is somewhere else stays there.
  screen.getByLabelText("Clear search").focus();
  await answer(3, [marigolds[0]]);
  expect(document.activeElement).toBe(screen.getByLabelText("Clear search"));
});

it("keeps a record only for words its row shows", async () => {
  const { type, answer, rows } = slowMatches();
  type("mar");
  const name = { name: "Name", value: "White marigolds" };
  const record = { ...marigolds[2], title: "stall.md", snippet: "For the fair" };
  await answer(1, [{ ...record, matchedFields: [name] }]);
  type("marig");
  expect(rows()).toEqual([expect.stringMatching(/^White marigolds.*For the fair/)]);
  // The file is found by its own name instead.
  type("stall");
  expect(rows()).toEqual([expect.stringMatching(/^stall\.md/)]);
});

it("opens a kept record from a click", async () => {
  const { type, answer } = slowMatches();
  type("mar");
  await answer(1, marigolds);
  type("marig");
  const row = screen.getByText("White marigolds").closest("button")!;
  row.focus();
  fireEvent.click(row);
  expect(screen.getByText("Viewing orders/stall.md")).toBeTruthy();
  // Going back shows what the box still asks for.
  fireEvent.click(screen.getByLabelText("Back"));
  expect(screen.getByText("White marigolds")).toBeTruthy();
  // An answer leaves the keys alone once the person has left the box.
  screen.getByRole("textbox").focus();
  screen.getByRole("textbox").blur();
  await answer(2, [marigolds[0]]);
  expect(document.activeElement).toBe(document.body);
});

it("opens kept records where they are placed, or adds them to this canvas", async () => {
  const data = { to: "data", datasetId: "stock", tableId: "item" };
  const { type, answer, answerTable, rows, jump, fair, ctx } = slowMatches([
    { to: "file", path: "orders/stall.md" },
    { ...data, datasetPath: "orders/dataset.json" },
  ]);
  await screen.findByText("Table · Spring fair");
  type("mar");
  await answer(1, marigolds);
  await answerTable("orders/dataset.json", "mar", ["Marigold tray"]);
  type("marig");
  expect(rows()).toHaveLength(3);
  fireEvent.click(screen.getByText("White marigolds"));
  fireEvent.click(screen.getByText("Marigold tray"));
  expect(jump.mock.calls.map(([to]) => [to.canvas, to.card])).toEqual(
    fair.cards.map((card) => [fair.id, card.id]),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Add Stall from Spring fair to this canvas" }),
  );
  expect(ctx.open).toHaveBeenLastCalledWith({ kind: "file", path: "orders/stall.md" });
  fireEvent.click(
    screen.getByRole("button", { name: "Add Items from Spring fair to this canvas" }),
  );
  expect(ctx.open).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "table", datasetId: "stock", tableId: "item" }),
  );
});

it("shows more than sixty kept matches, and none whose file is gone", async () => {
  const { type, answer, rows, show, open } = slowMatches();
  const comment = { ...said("note", "Check marigolds"), linkedFilePath: "orders/stall.md" };
  const many = Array.from({ length: 70 }, (_, i) => said(`order-${i}`, `Order marigolds ${i}`));
  type("mar");
  await answer(1, [{ ...comment, channelWireId: undefined }, marigolds[2], ...many]);
  type("marig");
  expect(rows()).toHaveLength(60);
  fireEvent.click(screen.getByText("Show more"));
  expect(rows()).toHaveLength(72);
  fireEvent.click(screen.getByText("Order marigolds 69"));
  expect(open).toHaveBeenLastCalledWith({
    thread: "order-69",
    message: "post",
    room: "fair-room",
  });
  show({ files: [] });
  expect(rows()).toHaveLength(70);
  expect(screen.queryByText(/Check marigolds|White marigolds/)).toBeNull();
});

it("lets kept conversations and records go for good with their home, access or search", async () => {
  const { type, answer, rows, show } = slowMatches();
  let asked = 0;
  const keep = async () => {
    type("mar");
    await answer(++asked, marigolds);
    type("marig");
    expect(rows()).toHaveLength(2);
  };
  // Another home, a canvas that is no longer here, or a folder that was deleted.
  for (const other of [{ workspaceId: "other" }, { canvases: [] }, { deleted: ["gone"] }]) {
    await keep();
    show(other);
    expect(rows()).toEqual([]);
    show();
    expect(rows()).toEqual([]);
  }
  await keep();
  type("");
  type("marigo");
  expect(rows()).toEqual([]);
  // A search that finds nothing, or fails, even while it is tried again.
  await keep();
  await answer(++asked, []);
  type("marigo");
  expect(rows()).toEqual([]);
  await keep();
  await answer(++asked, new Error("offline"));
  expect(rows()).toEqual([]);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  type("marigo");
  expect(rows()).toEqual([]);
});

it("opens nothing kept from before a message, record or access went", async () => {
  const { type, asked, answer, answerTable, rows, press, open, close, ctx, ...home } =
    slowMatches();
  const { changed, tablesChanged, show, unlist } = home;
  const stock = "orders/dataset.json";
  await screen.findAllByText("Items");
  let times = 0;
  const search = async () => {
    type("mar");
    await answer(++times, marigolds);
    await answerTable(stock, "mar", ["Marigold tray"]);
  };
  const nothing = () => {
    expect(rows()).toEqual([]);
    screen.getByRole("textbox").focus();
    press("Enter");
    press("ArrowDown");
    press("Enter");
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
    expect(screen.queryByText(/^Viewing/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add to canvas" })).toBeNull();
    for (const opened of [open, close, vi.mocked(ctx.open)]) expect(opened).not.toHaveBeenCalled();
  };
  // A deleted message, an edited file, and access, which names no home.
  for (const gone of [
    { workspaceId: "home", chatChanged: true as const, paths: [] },
    { workspaceId: "home", paths: ["orders/stall.md"] },
    {},
  ]) {
    // After the letter, and before it.
    await search();
    type("marig");
    expect(rows()).toHaveLength(3);
    changed({ ...gone, workspaceId: "other" });
    expect(rows()).toHaveLength(3);
    changed(gone);
    nothing();
    // Nor for the words that had found them.
    type("mar");
    nothing();
    await search();
    changed(gone);
    type("marig");
    nothing();
  }
  // A table's records, which change without any of those.
  for (const [on, gone] of [
    ["onCollectionRecordsChanged", { datasetId: "stock" }],
    ["onCollectionRulesChanged", { datasetId: "stock" }],
    ["onCollectionCopyChanged", {}],
    ["onAutomationRunsChanged", {}],
  ] as const) {
    await search();
    type("marig");
    tablesChanged(on, { ...gone, workspaceId: "other" });
    expect(rows()).toHaveLength(3);
    tablesChanged(on, { ...gone, workspaceId: "home" });
    nothing();
  }
  // While the box holds words that are not searched.
  for (const words of ["-", "a".repeat(1001)]) {
    await search();
    type(words);
    changed({ workspaceId: "home", chatChanged: true, paths: [] });
    type("marig");
    nothing();
  }
  // An answer that was already on its way.
  type("mar");
  await answerTable(stock, "mar", ["Marigold tray"]);
  await asked(++times);
  changed({ workspaceId: "home" });
  await answer(times, marigolds);
  expect(rows()).toHaveLength(4);
  type("marig");
  nothing();
  // The first table to answer the new words brings none back.
  await search();
  type("marig");
  tablesChanged("onCollectionRecordsChanged", { workspaceId: "home", datasetId: "stock" });
  await answerTable("other/dataset.json", "marig", ["Marigold pot"]);
  expect(rows()).toEqual([expect.stringContaining("Marigold pot")]);
  await asked(++times);
  type("");
  await answer(times, marigolds);
  // A Room, file and table that are no longer the person's, before anything says so.
  await search();
  await unlist("stock");
  type("marig");
  show({ canvases: [], files: [] });
  nothing();
});

it("keeps table records from tables that had answered, while they are still listed", async () => {
  const { type, answerTable, rows, press, show, unlist } = slowMatches();
  const [stock, other] = ["orders/dataset.json", "other/dataset.json"];
  await screen.findAllByText("Items");
  type("Op");
  // The other table never answers for these words.
  await answerTable(stock, "Op", ["Open", "Opal"]);
  expect(rows()).toHaveLength(2);
  type("Ope");
  expect(rows()).toEqual([expect.stringContaining("Open")]);
  type("Open");
  await answerTable(other, "Open", ["Open late"]);
  expect(rows()).toEqual([
    expect.stringMatching(/^Open(?! late)/),
    expect.stringContaining("Open late"),
  ]);
  // Once every table has answered, only what they found is left.
  await answerTable(stock, "Open", []);
  expect(rows()).toEqual([expect.stringContaining("Open late")]);
  for (const words of ["Open l", "Ope"]) {
    type(words);
    expect(rows()).toEqual([expect.stringContaining("Open late")]);
  }
  // They go for good with a deleted folder or another set of canvases.
  for (const gone of [{ deleted: ["other"] }, { canvases: [] }]) {
    show(gone);
    expect(rows()).toEqual([]);
    show();
    expect(rows()).toEqual([]);
    type("Open");
    await answerTable(other, "Open", ["Open late"]);
    type("Ope");
    expect(rows()).toHaveLength(1);
  }
  await unlist("other");
  expect(rows()).toEqual([]);
  type("Open");
  expect(rows()).toEqual([]);
  type("Op");
  await answerTable(stock, "Op", ["Open"]);
  type("Ope");
  // They go for good with an emptied box, another home or a search that fails.
  type("");
  type("Ope");
  expect(rows()).toEqual([]);
  type("Op");
  await answerTable(stock, "Op", ["Open"]);
  show({ workspaceId: "other" });
  show();
  type("Ope");
  expect(rows()).toEqual([]);
  type("Op");
  await answerTable(stock, "Op", ["Open"]);
  api.dataset.mockRejectedValueOnce(new Error("offline"));
  type("Ope");
  expect(rows()).toHaveLength(1);
  await screen.findByText("Some tables couldn’t be searched.");
  type("Open");
  expect(rows()).toEqual([]);
  // A record's newest match is the one kept, also while another table still searches.
  await unlist("");
  type("Op");
  await answerTable(stock, "Op", ["Opal"]);
  type("Ope");
  await answerTable(stock, "Ope", ["Open late"]);
  type("Open");
  expect(rows()).toEqual([expect.stringContaining("Open late")]);
  // Enter opens one that still holds the words.
  type("Op");
  await answerTable(stock, "Op", ["Open"]);
  type("Ope");
  press("Enter");
  expect(screen.getByRole("button", { name: "Add to canvas" })).toBeTruthy();
});

function decisionSearch(search: boolean, placed: (string | number | undefined)[] = []) {
  const path = "design/dataset.json";
  const datasetId = "design";
  const tableId = "decisions";
  const table = { kind: "table", path, datasetId, tableId };
  api.dataset.mockImplementation(async ({ action }) =>
    action === "invoke"
      ? {
          kind: "invoked",
          result: {
            rows: [
              { id: 0, version: 1, values: { decision: "Keep the caption", status: "Review" } },
              { id: 1, version: 2, values: { decision: "Widen the crop", status: "Review" } },
              { id: "1", version: 3, values: { decision: "Move the logo", status: "Review" } },
            ],
            nextCursor: null,
          },
        }
      : {
          kind: "list",
          nextCursor: null,
          datasets: [
            {
              datasetId,
              datasetPath: path,
              name: "Design",
              operations: [
                { kind: "read", readOnly: true, tableId, fieldIds: ["key", "status", "decision"] },
              ],
              tables: [
                {
                  tableId,
                  primaryKeyFieldId: "key",
                  name: "Decisions",
                  fields: [
                    { fieldId: "key", name: "Key", type: "text", generated: "record-id" },
                    { fieldId: "status", name: "Status", type: "select", options: ["Review"] },
                    { fieldId: "decision", name: "Decision", type: "text" },
                  ],
                },
              ],
            },
          ],
        },
  );
  const canvas = newCanvas("Screenshots");
  const links = placed.map((recordId, index) => {
    const reference = String(index).repeat(43);
    canvas.cards.push({
      reference,
      id: crypto.randomUUID(),
      z: index + 1,
      bounds: { x: 0, y: 0, width: 400, height: 400 },
      view: { kind: "board", field: "status" },
    });
    return { reference, open: { to: "data", datasetPath: path, datasetId, tableId, recordId } };
  });
  api.describeWorkReferences.mockResolvedValue({ links });
  const jump = vi.fn();
  const home = context();
  home.folder = canvasFolder(canvas.id);
  const { ctx, close } = picker(home, { search, findCanvases: [canvas], onOpenWidget: jump });
  const type = (value: string) =>
    fireEvent.change(screen.getByRole("textbox"), { target: { value } });
  type("Rev");
  return { ctx, close, jump, table, canvas, type };
}

it("adds a decision beside the screenshot from Library search without opening its list", async () => {
  const { ctx, close, table } = decisionSearch(false);
  fireEvent.click(
    await screen.findByRole("button", { name: /^Add Keep the caption, record, Decisions/ }),
  );
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith({
    ...table,
    recordId: 0,
    name: "Keep the caption",
  });
  expect(close).toHaveBeenCalledOnce();
  expect(api.searchWorkspace).not.toHaveBeenCalled();
});

it("opens a record preview and places that record with no list settings", async () => {
  const { ctx, table } = decisionSearch(true);
  fireEvent.click(await screen.findByRole("button", { name: /^Preview Move the logo/ }));
  expect(screen.getByText("Record · Decisions")).toBeTruthy();
  expect(screen.getByText("Status · Review")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add to canvas" }));
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith({
    ...table,
    recordId: "1",
    name: "Move the logo",
  });
});

it("drops a preview when the matching decision is deleted", async () => {
  const { ctx } = decisionSearch(true);
  fireEvent.click(await screen.findByRole("button", { name: /^Preview Keep the caption/ }));
  expect(screen.getByText("Record · Decisions")).toBeTruthy();
  const read = api.dataset.getMockImplementation()!;
  api.dataset.mockImplementation(async (input) =>
    input.action === "invoke" ? page([]) : read(input),
  );
  act(() =>
    api.onCollectionRecordsChanged.mock.calls.at(-1)![0]({
      workspaceId: "home",
      datasetId: "design",
    }),
  );
  await screen.findByText("No matches");
  expect(screen.queryByRole("button", { name: "Add to canvas" })).toBeNull();
  expect(ctx.open).not.toHaveBeenCalled();
});

it("jumps to exact typed record widgets before the list and places only the matching row", async () => {
  const { ctx, table, canvas, jump, type } = decisionSearch(true, [undefined, 1, "1"]);
  await screen.findByRole("button", { name: /^Open Move the logo/ });
  type("Review");
  for (const title of ["Keep the caption", "Widen the crop", "Move the logo"])
    fireEvent.click(screen.getByRole("button", { name: new RegExp("^Open " + title) }));
  expect(jump.mock.calls.map(([location]) => location.card)).toEqual(
    canvas.cards.map((card) => card.id),
  );
  expect(jump.mock.calls[1]![0].view).toBeUndefined();
  expect(screen.queryByRole("button", { name: /^Add Move the logo/ })).toBeNull();
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Add Keep the caption from Decisions to this canvas" }),
  );
  expect(ctx.open).toHaveBeenCalledExactlyOnceWith({
    ...table,
    recordId: 0,
    name: "Keep the caption",
  });
});

it("finds a table's record past any that match only by an id the table doesn't show", async () => {
  const hidden = Array.from({ length: 50 }, (_, i) => ({ id: `Ope-${i}`, status: "Done" }));
  await searchTables("Ope", async ({ input }) =>
    input.after
      ? page([{ id: "r1", status: "Open" }])
      : page(hidden, { id: "Ope-49", value: "Ope-49" }),
  );
  const found = await screen.findByRole("button", { name: /^Preview Open/ });
  expect(found.textContent).toContain("Items");
  expect(screen.queryByTitle("Add this record to the canvas")).toBeNull();
  expect(screen.queryByRole("button", { name: /Done/ })).toBeNull();
});

it("never says a table it couldn't search holds no matches", async () => {
  await searchTables("Shut", async () => {
    throw Error("The table is busy.");
  });
  await screen.findByText("Some tables couldn’t be searched.");
  expect(screen.queryByText("No matches")).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "x".repeat(201) } });
  await screen.findByText(/Table searches accept 200 characters/);
  expect(screen.queryByText("No matches")).toBeNull();
});

it("shows a table's records while a slow one still searches, then says that one couldn't be searched", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(Error("Timed out.")), ms);
    return stop.signal;
  });
  try {
    const many = async (input: { after?: string; action?: string }) => {
      const page = (await listed(input)) as { datasets: Record<string, unknown>[] };
      const [stock] = page.datasets.filter(({ datasetId }) => datasetId === "stock");
      // Six tables that never answer come before the one that does.
      const stuck = Array.from({ length: 6 }, (_, i) => ({
        ...stock,
        datasetId: `stuck-${i}`,
        datasetPath: `stuck-${i}/dataset.json`,
      }));
      return stock ? { ...page, datasets: [...stuck, stock] } : page;
    };
    const cancelled = vi.fn();
    api.dataset.mockImplementation(async (input) => {
      const asked = input as unknown as Read & { datasetPath: string };
      if (asked.action === "cancelInvoke") return cancelled();
      if (asked.action !== "invoke") return many(input);
      return asked.datasetPath.startsWith("stuck")
        ? new Promise(() => {})
        : page([{ id: "r1", status: "Open" }]);
    });
    picker(context(), { search: true });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ope" } });
    await screen.findByRole("button", { name: /^Preview Open/ }, { timeout: 2_000 });
    expect(screen.queryByText("Some tables couldn’t be searched.")).toBeNull();
    expect(cancelled).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await screen.findByText("Some tables couldn’t be searched.");
    expect(cancelled).toHaveBeenCalledTimes(6);
    expect(screen.getByRole("button", { name: /^Preview Open/ })).toBeTruthy();
  } finally {
    vi.useRealTimers();
    timeout.mockRestore();
  }
});

it("shows a recovered table's records on Try again while another still can't be reached", async () => {
  const second = async (input: { after?: string; action?: string }) => {
    const page = (await listed(input)) as { datasets: Record<string, unknown>[] };
    const [stock] = page.datasets.filter(({ datasetId }) => datasetId === "stock");
    const other = { ...stock, datasetId: "other", datasetPath: "other/dataset.json" };
    return stock ? { ...page, datasets: [stock, other] } : page;
  };
  let again = false;
  api.dataset.mockImplementation(async (input) => {
    const asked = input as unknown as Read & { datasetPath: string };
    if (asked.action === "cancelInvoke") return { kind: "cancelled" };
    if (asked.action !== "invoke") return second(input);
    if (!again) throw Error("The server is away.");
    return asked.datasetPath.startsWith("other")
      ? new Promise(() => {})
      : page([{ id: "r1", status: "Open" }]);
  });
  picker(context(), { search: true });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ope" } });
  const failed = await screen.findByText("Some tables couldn’t be searched.");
  again = true;
  fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  // Well before the other table's three seconds are up.
  await screen.findByRole("button", { name: /^Preview Open/ }, { timeout: 1_500 });
});

// Ctrl+K while the places of a home's widgets are still being read.
function slowPlaces() {
  const ctx = context();
  ctx.files = [
    { kind: "file", path: "plans/garden.md" },
    { kind: "file", path: "plans/garden shed.md" },
  ];
  const reference = "g".repeat(43);
  const canvas = newCanvas("Spring");
  canvas.cards.push({
    reference,
    id: crypto.randomUUID(),
    z: 1,
    bounds: { x: 0, y: 0, width: 400, height: 400 },
  });
  let read = deferred<unknown>();
  api.describeWorkReferences.mockImplementation(() => read.promise);
  const close = vi.fn();
  // The shell draws the widget's canvas before it moves there.
  const drawn: string[] = [];
  const Shown = () => {
    const [shown, show] = useState("");
    jump.mockImplementation(({ card }: { card: string }) => {
      flushSync(() => show(card));
      drawn.push(document.querySelector("output")!.textContent!);
    });
    return <output>{shown}</output>;
  };
  const jump = vi.fn();
  const view = (props: Partial<Parameters<typeof CanvasAdd>[0]> = {}, home = "home") => (
    <WorkspaceSessionProvider workspaceId={home}>
      <Shown />
      <CanvasAdd
        ctx={ctx}
        search
        close={close}
        findCanvases={[canvas]}
        onOpenWidget={jump}
        preview={(path) => <p>Viewing {path}</p>}
        {...props}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender, unmount } = render(view());
  const input = () => screen.getByRole("textbox");
  return {
    ctx,
    canvas,
    reference,
    jump,
    drawn,
    unmount,
    input,
    type: (value: string) => fireEvent.change(input(), { target: { value } }),
    enter: (more = {}) => fireEvent.keyDown(input(), { key: "Enter", ...more }),
    show: (props?: Parameters<typeof view>[0], home?: string) => rerender(view(props, home)),
    nextRead: () => (read = deferred<unknown>()),
    found: (path = "plans/garden.md") =>
      act(async () => read.resolve({ links: [{ reference, open: { to: "file", path } }] })),
    failed: () => act(async () => read.reject(new Error("The engine stopped."))),
    // No widget or file has opened, and nothing was added.
    nothingOpened: () => {
      expect(jump).not.toHaveBeenCalled();
      expect(ctx.open).not.toHaveBeenCalled();
      expect(screen.queryByText(/^Viewing/)).toBeNull();
    },
  };
}

it("opens the row that was on top at Enter once its widget is found", async () => {
  const { ctx, canvas, type, enter, show, found, jump, drawn, nothingOpened } = slowPlaces();
  type("garden");
  enter();
  nothingOpened();
  // Another match takes the top while the places are read.
  show({ ctx: { ...ctx, files: [{ kind: "file", path: "garden.md" }, ...ctx.files] } });
  await found();
  const card = canvas.cards[0]!.id;
  expect(jump).toHaveBeenCalledOnce();
  expect(jump).toHaveBeenCalledWith(expect.objectContaining({ canvas: canvas.id, card }));
  expect(drawn).toEqual([card]);
});

it("opens a row once for an Enter that is held down", async () => {
  const { type, enter, found, jump } = slowPlaces();
  type("garden");
  enter();
  enter({ repeat: true });
  await found();
  enter({ repeat: true });
  expect(jump).toHaveBeenCalledOnce();
});

it("waits for the places of a canvas that changes after Enter, and opens the row once", async () => {
  const { canvas, type, enter, show, nextRead, found, jump, nothingOpened } = slowPlaces();
  const changed = () => {
    nextRead();
    const reference = crypto.randomUUID().replaceAll("-", "").padEnd(43, "h");
    const added = { ...canvas.cards[0]!, id: crypto.randomUUID(), reference };
    show({ findCanvases: [{ ...canvas, cards: [...canvas.cards, added] }] });
  };
  type("garden");
  enter();
  changed();
  nothingOpened();
  await found();
  expect(jump).toHaveBeenCalledOnce();
  changed();
  await found();
  expect(jump).toHaveBeenCalledOnce();
});

it("previews the row, as a click does, when the places can't be read", async () => {
  const { type, enter, failed, jump } = slowPlaces();
  type("garden");
  enter();
  await failed();
  expect(screen.getByText("Viewing plans/garden.md")).toBeTruthy();
  expect(jump).not.toHaveBeenCalled();
});

type SlowPlaces = ReturnType<typeof slowPlaces>;
it.each<[string, (on: SlowPlaces) => void]>([
  ["the words change", ({ type }) => type("garden s")],
  [
    "the words change and change back",
    ({ type }) => {
      type("garden s");
      type("garden");
    },
  ],
  ["an arrow is pressed", ({ input }) => fireEvent.keyDown(input(), { key: "ArrowDown" })],
  ["something is pressed", () => fireEvent.pointerDown(document.body)],
  ["a screen reader clicks something", () => fireEvent.click(document.body)],
  ["the list is scrolled", ({ input }) => fireEvent.wheel(input())],
  ["the box loses the focus", ({ input }) => fireEvent.blur(input())],
  ["Add to canvas opens instead", ({ show }) => show({ search: false, findCanvases: undefined })],
  ["Ctrl+K closes", ({ unmount }) => unmount()],
  ["the home changes", ({ show }) => show({}, "other")],
  ["the version changes", ({ ctx, show }) => show({ ctx: { ...ctx, openVersion: { id: "v2" } } })],
  [
    "the version changes and changes back",
    ({ ctx, show }) => {
      show({ ctx: { ...ctx, openVersion: { id: "v2" } } });
      show();
    },
  ],
  [
    "the widgets go and Add to canvas opens at once",
    ({ show }) => {
      show({ findCanvases: [] });
      show({ search: false, findCanvases: undefined });
    },
  ],
  ["the row goes", ({ ctx, show }) => show({ ctx: { ...ctx, files: ctx.files.slice(1) } })],
])("forgets an Enter when %s before the places are read", async (_, change) => {
  const on = slowPlaces();
  on.type("garden");
  on.enter();
  change(on);
  await on.found();
  on.nothingOpened();
});

it("drops an Enter whose row had gone, even when the row comes back", async () => {
  const { ctx, canvas, type, enter, show, nextRead, found, nothingOpened } = slowPlaces();
  type("garden");
  enter();
  show({ ctx: { ...ctx, files: ctx.files.slice(1) } });
  await found();
  nothingOpened();
  nextRead();
  const added = { ...canvas.cards[0]!, id: crypto.randomUUID(), reference: "h".repeat(43) };
  show({ findCanvases: [{ ...canvas, cards: [...canvas.cards, added] }] });
  await found();
  nothingOpened();
});

it.each([{ isComposing: true }, { keyCode: 229 }])(
  "doesn't take the Enter that ends text composition, as %j",
  async (mark) => {
    const { type, enter, found, nothingOpened } = slowPlaces();
    type("garden");
    enter(mark);
    await found();
    nothingOpened();
  },
);

it("takes no Enter for the top row once the arrows were pressed for another", async () => {
  const { type, enter, input, found, jump, nothingOpened } = slowPlaces();
  type("garden");
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  enter();
  await found();
  nothingOpened();
  type("garden.");
  enter();
  expect(jump).toHaveBeenCalledOnce();
});

it("takes no Enter for the top row once the arrows were pressed before any row", async () => {
  const { ctx, type, enter, input, show, found, nothingOpened } = slowPlaces();
  show({ ctx: { ...ctx, files: [] } });
  type("garden");
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  show();
  enter();
  await found();
  nothingOpened();
});

it("takes no Enter for the top row when the row the arrows had reached goes", async () => {
  const { canvas, type, enter, input, show, nextRead, found, nothingOpened } = slowPlaces();
  type("garden");
  await found();
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  expect(document.activeElement).not.toBe(input());
  nextRead();
  const added = { ...canvas.cards[0]!, id: crypto.randomUUID(), reference: "h".repeat(43) };
  show({ findCanvases: [{ ...canvas, cards: [...canvas.cards, added] }] });
  expect(document.activeElement).toBe(input());
  enter();
  await found();
  nothingOpened();
});

it("takes an Enter again once new words follow the arrows", async () => {
  const { type, enter, input, found, jump } = slowPlaces();
  type("garde");
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  type("garden");
  enter();
  await found();
  expect(jump).toHaveBeenCalledOnce();
});
