// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ImportWorkspaceFilesResult } from "../../ipc/bridgeContract";
import { collectionsRefusalError } from "../../ipc/errorWords";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasAdd } from "./CanvasAdd";
import { importCanvasFiles } from "./canvasImport";
import type { CanvasContext, Point, Source } from "./types";

const api = vi.hoisted(() => ({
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
        sourceFiles: ["report/index.html"],
      },
      {
        root: "shared",
        authority: { kind: "share" },
        title: "Private tool",
        sourceFiles: ["shared/app.publish.json"],
      },
    ],
  })),
  dataset: vi.fn(async ({ after }: { after?: string }) => ({
    kind: "list",
    nextCursor: after ? null : "second",
    datasets: after
      ? [
          {
            datasetId: "stock",
            datasetPath: "orders/dataset.json",
            name: "Stock",
            operations: [
              { kind: "read", readOnly: true, tableId: "item", fieldIds: ["status", "due"] },
            ],
            tables: [
              {
                tableId: "item",
                name: "Items",
                fields: [
                  { fieldId: "status", name: "Status", type: "select", options: ["Open", "Done"] },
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
  })),
  importWorkspaceFiles: vi.fn<() => Promise<ImportWorkspaceFilesResult>>(),
  getDroppedFilePaths: ([file]: File[]) => (file.name === "virtual" ? [] : ["C:/in/" + file.name]),
  createWorkspaceFile: vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  })),
  createWorkspaceFolder: vi.fn(),
  keepCollectionsHere: vi.fn(async () => ({ kept: true })),
}));
vi.mock("../bridge", () => ({ bridge: () => api }));

const folder = "canvas-f0d85ec8-19ab-4aea-848a-e059e96b6a80";
function context() {
  const open = vi.fn<(source: Source | Source[], at?: Point) => void>();
  const report = vi.fn();
  const ctx: CanvasContext = {
    workspaceId: "home",
    title: "Print fair",
    folder,
    folders: [folder, "orders"],
    channel: {} as CanvasContext["channel"],
    files: [
      { path: folder + "/canvas.dohc.json", kind: "file" },
      { path: folder + "/flyer.pdf", kind: "file" },
      { path: "orders/intro.md", kind: "file" },
    ],
    settings: null,
    revision: 1,
    open,
    report,
    refresh: vi.fn(),
    notice: vi.fn(),
    openSettings: vi.fn(),
  };
  return ctx;
}

function picker() {
  const ctx = context();
  const close = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={ctx} close={close} preview={(path) => <p>Viewing {path}</p>} />
    </WorkspaceSessionProvider>,
  );
  return { ctx, close };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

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

it("offers the live app and addressed tables, hiding shared apps and unavailable lists", async () => {
  const { ctx, close } = picker();
  const table = await screen.findByRole("button", { name: "Add Items, table, Stock" });
  expect(screen.getByText("Place order")).toBeTruthy();
  expect(
    screen.queryByText(/Archived|Ambiguous|Private tool|Report|canvas\.dohc\.json/),
  ).toBeNull();
  fireEvent.click(table);
  expect(ctx.open).toHaveBeenCalledWith({
    kind: "table",
    path: "orders/dataset.json",
    datasetId: "stock",
    tableId: "item",
  });
  expect(close).toHaveBeenCalledOnce();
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

it("asks for the board grouping and opens a calendar with the one readable date", async () => {
  const { ctx } = picker();
  await screen.findByText("Items");
  fireEvent.click(screen.getByRole("button", { name: "Board" }));
  fireEvent.click(screen.getByText("Items"));
  expect(screen.queryByText("Internal")).toBeNull();
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Status"));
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
  fireEvent.click(screen.getByLabelText("Preview flyer.pdf"));
  expect(screen.getByText("Viewing " + folder + "/flyer.pdf")).toBeTruthy();
  expect(ctx.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Add to canvas" }));
  expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: folder + "/flyer.pdf" });
});

it("adds a new sticky as a separate Markdown file without replacing an existing note", async () => {
  const ctx = context();
  const path = folder + "/Sticky note.md";
  ctx.files = [...ctx.files, { path, kind: "file" }];
  const close = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={ctx} close={close} />
    </WorkspaceSessionProvider>,
  );
  fireEvent.click(screen.getByText("Sticky note"));
  await waitFor(() =>
    expect(ctx.open).toHaveBeenCalledWith({
      kind: "file",
      path: folder + "/Sticky note 2.md",
      sticky: true,
    }),
  );
  expect(api.createWorkspaceFile).toHaveBeenCalledWith({
    workspaceId: "home",
    relativePath: folder + "/Sticky note 2.md",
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

it("searches across folders, previews files and jumps to a canvas from the same sheet", async () => {
  const ctx = context();
  ctx.canvasTitles = new Map([
    [folder, ctx.title],
    ["canvas-shop", "Shop"],
  ]);
  const jump = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd
        ctx={ctx}
        search
        close={vi.fn()}
        onOpenCanvas={jump}
        preview={(path) => <p>Viewing {path}</p>}
      />
    </WorkspaceSessionProvider>,
  );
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
  expect(jump).toHaveBeenCalledWith("canvas-shop");
});

it("copies from the device to the original canvas even after the sheet closes", async () => {
  const work = deferred<ImportWorkspaceFilesResult>();
  api.importWorkspaceFiles.mockReturnValueOnce(work.promise);
  const { ctx, close } = picker();
  await screen.findByText("Place order");
  fireEvent.click(screen.getByText("Files"));
  fireEvent.click(screen.getByText("From device"));
  expect(close).toHaveBeenCalledOnce();
  expect(api.importWorkspaceFiles).toHaveBeenCalledWith({ workspaceId: "home", targetDir: folder });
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

it("does nothing when the native picker is cancelled", async () => {
  const ctx = context();
  api.importWorkspaceFiles.mockResolvedValueOnce({ imported: [], skipped: 0 });
  await importCanvasFiles(ctx);
  expect(ctx.refresh).not.toHaveBeenCalled();
  expect(ctx.report).not.toHaveBeenCalled();
  expect(ctx.open).not.toHaveBeenCalled();
});
