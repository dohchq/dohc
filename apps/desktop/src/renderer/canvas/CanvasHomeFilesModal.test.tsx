// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { saveDraftsBeforeVersionChange } from "../pendingEditorDrafts";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasHomeFilesModal } from "./CanvasHomeFilesModal";

const api = vi.hoisted(() => ({
  platform: "win32",
  files: [] as WorkspaceFileEntry[],
  listWorkspaceFiles: vi.fn(),
  createWorkspaceFile: vi.fn(),
}));
vi.mock("../bridge", () => ({ bridge: () => api }));

beforeEach(() => {
  api.files = [];
  api.listWorkspaceFiles.mockReset();
  api.createWorkspaceFile.mockReset();
  api.listWorkspaceFiles.mockImplementation(async () => ({ files: api.files }));
});
afterEach(cleanup);

function notes(count: number): WorkspaceFileEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    path: `notes/note-${String(i).padStart(4, "0")}.md`,
    kind: "file" as const,
  }));
}

function modal(
  files: readonly WorkspaceFileEntry[] | undefined,
  revision = 0,
  initialQuery?: string,
  onOpenFile = vi.fn(),
) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasHomeFilesModal
        workspaceId="home"
        files={files}
        revision={revision}
        {...(initialQuery === undefined ? {} : { initialQuery })}
        onOpenFile={onOpenFile}
        onRefreshFiles={vi.fn()}
        onClose={vi.fn()}
      />
    </WorkspaceSessionProvider>
  );
}

const rowPaths = () =>
  screen.getAllByTestId("home-file-row").map((row) => row.getAttribute("data-path"));

it("lists files in localeCompare order without folders or canvas markers", async () => {
  api.files = [
    { path: "zebra.md", kind: "file" },
    { path: "Éclair.md", kind: "file" },
    { path: "apple.md", kind: "file" },
    { path: "Banana.md", kind: "file" },
    { path: "eclair.md", kind: "file" },
    { path: "Apple.md", kind: "file" },
    { path: "café/menu.md", kind: "file" },
    { path: "cafe/menu.md", kind: "file" },
    { path: "photos", kind: "folder" },
    { path: "canvas-1/canvas.dohc.json", kind: "file" },
  ] as WorkspaceFileEntry[];
  render(modal([]));

  const expected = api.files
    .filter((file) => file.kind === "file" && !file.path.endsWith("/canvas.dohc.json"))
    .map((file) => file.path)
    .sort((a, b) => a.localeCompare(b));
  await waitFor(() => expect(rowPaths()).toEqual(expected));
  expect(rowPaths()).not.toContain("photos");
  expect(rowPaths()).not.toContain("canvas-1/canvas.dohc.json");
});

it("says the files are loading, or could not be read, before it calls a home empty", async () => {
  let answer!: (result: { files: WorkspaceFileEntry[] }) => void;
  api.listWorkspaceFiles.mockImplementationOnce(() => new Promise((done) => (answer = done)));
  render(modal(undefined));
  expect(screen.getByRole("status").textContent).toBe("Loading files…");
  expect(screen.queryByText("No files yet.")).toBeNull();
  await act(async () => answer({ files: [] }));
  expect(screen.getByText("No files yet.")).toBeTruthy();
  cleanup();

  api.listWorkspaceFiles.mockRejectedValueOnce(Error(""));
  render(modal(undefined));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load your files.");
  expect(screen.queryByText("No files yet.")).toBeNull();
});

it("finds a match beyond the first rendered rows", async () => {
  api.files = notes(500);
  render(modal([]));
  await waitFor(() => expect(screen.getAllByTestId("home-file-row")).toHaveLength(200));
  expect(rowPaths()).not.toContain("notes/note-0420.md");

  fireEvent.change(screen.getByLabelText("Filter files"), { target: { value: "note-042" } });
  await waitFor(() =>
    expect(rowPaths()).toEqual(Array.from({ length: 10 }, (_, i) => `notes/note-042${i}.md`)),
  );

  fireEvent.change(screen.getByLabelText("Filter files"), { target: { value: "NOTE-0420" } });
  await waitFor(() => expect(rowPaths()).toEqual(["notes/note-0420.md"]));
});

it("shows the first 200 files and reaches every file with Show more", async () => {
  api.files = notes(500);
  render(modal([]));
  await waitFor(() => expect(screen.getAllByTestId("home-file-row")).toHaveLength(200));

  fireEvent.click(screen.getByRole("button", { name: "Show more (300 more)" }));
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(400);
  fireEvent.click(screen.getByRole("button", { name: "Show more (100 more)" }));
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(500);
  expect(rowPaths().at(-1)).toBe("notes/note-0499.md");
  expect(screen.queryByTestId("home-files-show-more")).toBeNull();
});

it("shows more files when scrolled near the bottom", async () => {
  api.files = notes(500);
  render(modal([]));
  await waitFor(() => expect(screen.getAllByTestId("home-file-row")).toHaveLength(200));

  const list = screen.getByRole("list").parentElement!;
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: 6400 });
  Object.defineProperty(list, "clientHeight", { configurable: true, value: 500 });
  list.scrollTop = 1000;
  fireEvent.scroll(list);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(200);

  list.scrollTop = 5700;
  fireEvent.scroll(list);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(400);
});

it("reads again on a new revision while keeping the shown rows", async () => {
  api.files = notes(3);
  const { rerender } = render(modal([], 0));
  await waitFor(() => expect(rowPaths()).toHaveLength(3));
  expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(1);
  const firstRow = screen.getAllByTestId("home-file-row")[0];

  let finish!: () => void;
  api.listWorkspaceFiles.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ files: [...notes(3), { path: "new.md", kind: "file" }] });
      }),
  );
  rerender(modal([], 1));
  await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(2));
  // The earlier listing stays on screen while the new read is pending.
  expect(rowPaths()).toHaveLength(3);
  expect(screen.getAllByTestId("home-file-row")[0]).toBe(firstRow);

  await act(async () => finish());
  await waitFor(() => expect(rowPaths()).toContain("new.md"));
  expect(screen.getAllByTestId("home-file-row")[1]).toBe(firstRow);

  rerender(modal([], 1));
  expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(2);
});

it("falls back to the desk's files when a later read fails", async () => {
  api.files = notes(3);
  const { rerender } = render(modal(notes(3), 0));
  await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(rowPaths()).toHaveLength(3));

  api.listWorkspaceFiles.mockImplementationOnce(async () => {
    throw new Error("listing failed");
  });
  const deskFiles: WorkspaceFileEntry[] = [{ path: "desk-only.md", kind: "file" }];
  rerender(modal(deskFiles, 1));
  await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(rowPaths()).toEqual(["desk-only.md"]));

  // While a subsequent retry is pending, stay on the desk fallback rather than
  // flashing back to the stale pre-error listing.
  let resolveRetry!: (value: { files: WorkspaceFileEntry[] }) => void;
  api.listWorkspaceFiles.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRetry = resolve;
      }),
  );
  rerender(modal(deskFiles, 2));
  await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(3));
  expect(rowPaths()).toEqual(["desk-only.md"]);

  resolveRetry({ files: [{ path: "recovered.md", kind: "file" }] });
  await waitFor(() => expect(rowPaths()).toEqual(["recovered.md"]));
});

it("starts a new filter at the top with the first rows", async () => {
  api.files = notes(500);
  render(modal([]));
  await waitFor(() => expect(screen.getAllByTestId("home-file-row")).toHaveLength(200));

  const list = screen.getByRole("list").parentElement!;
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: 6400 });
  Object.defineProperty(list, "clientHeight", { configurable: true, value: 500 });
  list.scrollTop = 5700;
  fireEvent.scroll(list);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(400);

  // "note-0" matches every file, so the filtered list is still longer than 200.
  fireEvent.change(screen.getByLabelText("Filter files"), { target: { value: "note-0" } });
  expect(list.scrollTop).toBe(0);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(200);
  expect(screen.getByRole("button", { name: "Show more (300 more)" })).toBeTruthy();

  // Clearing the filter also starts back at the first 200 rows instead of the
  // earlier expanded 400-row count.
  fireEvent.change(screen.getByLabelText("Filter files"), { target: { value: "" } });
  expect(list.scrollTop).toBe(0);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(200);
});

it("creates an untitled note at the top of the home in one click and opens it", async () => {
  api.files = [
    { path: "Untitled.md", kind: "file" },
    { path: "notes/Untitled 2.md", kind: "file" },
  ];
  api.createWorkspaceFile.mockImplementation(async ({ relativePath }) => ({ path: relativePath }));
  const onOpenFile = vi.fn();
  render(modal([], 0, undefined, onOpenFile));
  await waitFor(() => expect(rowPaths()).toContain("Untitled.md"));

  fireEvent.click(screen.getByTestId("home-new-note"));
  await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("Untitled 2.md"));
  expect(api.createWorkspaceFile).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    relativePath: "Untitled 2.md",
    initialText: "",
    exclusive: true,
  });
  expect(screen.queryByRole("textbox", { name: "New note name" })).toBeNull();
});

it("still creates a new note when the window closes while the names are read", async () => {
  let answer!: (listed: unknown) => void;
  api.listWorkspaceFiles.mockImplementation(({ folderPath }: { folderPath?: string }) =>
    folderPath === "." ? new Promise((resolve) => (answer = resolve)) : new Promise(() => {}),
  );
  api.createWorkspaceFile.mockImplementation(async ({ relativePath }) => ({ path: relativePath }));
  const onOpenFile = vi.fn();
  const view = render(modal(notes(1), 0, undefined, onOpenFile));

  fireEvent.click(screen.getByTestId("home-new-note"));
  view.unmount();
  answer({ files: [], folders: [] });
  await waitFor(() => expect(api.createWorkspaceFile).toHaveBeenCalledOnce());
  expect(onOpenFile).not.toHaveBeenCalled();
});

it("lets the version change only once a new note is created", async () => {
  let answer!: (listed: unknown) => void;
  let made!: (created: unknown) => void;
  api.listWorkspaceFiles.mockImplementation(({ folderPath }: { folderPath?: string }) =>
    folderPath === "." ? new Promise((resolve) => (answer = resolve)) : new Promise(() => {}),
  );
  api.createWorkspaceFile.mockImplementation(() => new Promise((resolve) => (made = resolve)));
  render(modal(notes(1)));
  const changing = vi.fn();
  fireEvent.click(screen.getByTestId("home-new-note"));
  void saveDraftsBeforeVersionChange("home").then(changing);

  answer({ files: [], folders: [] });
  await waitFor(() => expect(api.createWorkspaceFile).toHaveBeenCalledOnce());
  expect(changing).not.toHaveBeenCalled();
  made({ path: "Untitled.md" });
  await waitFor(() => expect(changing).toHaveBeenCalledWith(null));
});

it.each([
  { listing: "is being read", files: undefined },
  { listing: "missed them", files: notes(1) },
])("names a new note past files at the top level when the listing $listing", async ({ files }) => {
  api.listWorkspaceFiles.mockImplementation(({ folderPath }: { folderPath?: string }) =>
    folderPath === "."
      ? Promise.resolve({
          files: [{ path: "untitled.md", kind: "file" }],
          folders: ["Untitled 2.md"],
        })
      : new Promise(() => {}),
  );
  api.createWorkspaceFile.mockImplementation(async ({ relativePath }) => ({ path: relativePath }));
  const onOpenFile = vi.fn();
  render(modal(files, 0, undefined, onOpenFile));

  fireEvent.click(screen.getByTestId("home-new-note"));
  await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("Untitled 3.md"));
  expect(api.createWorkspaceFile).toHaveBeenCalledOnce();
});
