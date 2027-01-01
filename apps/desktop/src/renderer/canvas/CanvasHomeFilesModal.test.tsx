// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasHomeFilesModal } from "./CanvasHomeFilesModal";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

type Bridge = NonNullable<Window["dohcDesktop"]>;
const api = vi.hoisted(() => ({
  platform: "win32",
  files: [] as WorkspaceFileEntry[],
  listWorkspaceFiles: vi.fn(),
  onSearchResults: vi.fn<Bridge["onSearchResults"]>(() => vi.fn()),
  searchWorkspace: vi.fn<Bridge["searchWorkspace"]>(),
  cancelWorkspaceSearch: vi.fn(async () => {}),
  createWorkspaceFile: vi.fn(),
}));
vi.mock("../bridge", () => ({ bridge: () => api }));

beforeEach(() => {
  api.files = [];
  api.listWorkspaceFiles.mockReset();
  api.listWorkspaceFiles.mockImplementation(async () => ({
    files: api.files,
    visibility: { status: "ready", rules: [] },
  }));
  api.searchWorkspace.mockReset().mockResolvedValue({ status: "accepted" });
});
afterEach(cleanup);

function notes(count: number): WorkspaceFileEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    path: `notes/note-${String(i).padStart(4, "0")}.md`,
    kind: "file" as const,
  }));
}

function modal(files: readonly WorkspaceFileEntry[], revision = 0, onOpenFile = vi.fn()) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasHomeFilesModal
        workspaceId="home"
        files={files}
        revision={revision}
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
});

function hit(path: string, preview: string) {
  return { path, preview, line: 1, column: 1, matchStart: 0, matchEnd: 1 };
}

it("searches file contents on request and opens the listed file by its matching words", async () => {
  const user = userEvent.setup();
  const open = vi.fn();
  const promise = "Box A/Slip 65.md";
  const closed = "Box B/Slip 32.md";
  const gold = "Box B/Slip 94.md";
  api.files = [promise, closed, gold, "private.md", "desk/canvas.dohc.json"].map((path) => ({
    path,
    kind: "file",
  }));
  api.listWorkspaceFiles.mockResolvedValueOnce({
    files: api.files,
    visibility: { status: "ready", rules: [{ path: "private.md", visibility: "hidden" }] },
  });
  render(modal([], 0, open));
  await screen.findByText(promise);
  const filter = screen.getByRole("searchbox", { name: "Filter files" });
  await user.type(filter, " copper finch ");
  expect(api.searchWorkspace).not.toHaveBeenCalled();
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Search file contents" }));
  await user.keyboard("{Enter}");
  expect(screen.getByRole("status").textContent).toContain("Searching file contents");
  const { searchId } = api.searchWorkspace.mock.calls[0]![0];
  expect(api.searchWorkspace).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    query: "copper finch",
    searchId,
  });
  await act(async () =>
    api.onSearchResults.mock.calls.at(-1)![0]({
      searchId,
      done: true,
      limitHit: true,
      entries: [
        hit(promise, "Open promise: reserve one copper finch for Sora."),
        hit(promise, "Duplicate line"),
        hit(closed, "Copper finch. Already dispatched to Priya. Closed."),
        { ...hit(gold, "Chat only"), surface: "chat" },
        hit("unlisted.md", "Unlisted"),
        hit("private.md", "Hidden"),
        hit("desk/canvas.dohc.json", "Canvas marker"),
      ],
    }),
  );
  expect(rowPaths()).toEqual([promise, closed]);
  expect(screen.getByRole("status").textContent).toContain("Showing the first matches");
  expect(screen.getByText(/Already dispatched/)).toBeTruthy();
  const row = screen.getByRole("button", { name: /Open promise.*Sora/ });
  await user.tab();
  expect(document.activeElement).toBe(row);
  await user.keyboard("{Enter}");
  expect(open).toHaveBeenCalledExactlyOnceWith(promise);
});

it("can search inside files even when a different file matches by name", async () => {
  api.files = ["Copper finch.md", "Box A/Slip 65.md"].map((path) => ({ path, kind: "file" }));
  render(modal([]));
  await screen.findByText("Copper finch.md");
  const filter = screen.getByLabelText("Filter files");
  fireEvent.change(filter, { target: { value: "copper finch" } });
  expect(rowPaths()).toEqual(["Copper finch.md"]);
  expect(api.searchWorkspace).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Search file contents" }));
  expect(screen.queryByTestId("home-file-row")).toBeNull();
  await act(async () =>
    api.onSearchResults.mock.calls.at(-1)![0]({
      searchId: api.searchWorkspace.mock.calls[0]![0].searchId,
      done: true,
      limitHit: false,
      entries: [hit("Box A/Slip 65.md", "Open promise: reserve one copper finch for Sora.")],
    }),
  );
  expect(rowPaths()).toEqual(["Box A/Slip 65.md"]);
  fireEvent.click(screen.getByRole("button", { name: "Show all files" }));
  expect(document.activeElement).toBe(filter);
  expect(rowPaths()).toEqual(["Box A/Slip 65.md", "Copper finch.md"]);
});

it("retries a refused search without discarding the words or reporting an empty home", async () => {
  const user = userEvent.setup();
  api.files = notes(1);
  api.searchWorkspace.mockResolvedValueOnce({ status: "refused", code: "workspace-updating" });
  render(modal([]));
  await screen.findByText(api.files[0]!.path);
  const filter = screen.getByLabelText<HTMLInputElement>("Filter files");
  await user.type(filter, "starling");
  await user.tab();
  await user.keyboard("{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("still reading");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again" }));
  expect(fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })).toBe(false);
  await user.keyboard("{Enter}{Enter}");
  expect(api.searchWorkspace).toHaveBeenCalledTimes(2);
  expect(filter.value).toBe("starling");
  expect(api.searchWorkspace.mock.calls[1]![0].query).toBe("starling");
  await act(async () =>
    api.onSearchResults.mock.calls.at(-1)![0]({
      searchId: api.searchWorkspace.mock.calls[1]![0].searchId,
      done: true,
      limitHit: false,
      entries: [hit(api.files[0]!.path, "A starling")],
    }),
  );
  await user.tab();
  expect(document.activeElement).toBe(screen.getByTestId("home-file-row"));
});

it("keeps a double click from clearing the words and explains a retired result", async () => {
  const user = userEvent.setup();
  api.files = notes(1);
  const { rerender } = render(modal([]));
  await screen.findByText(api.files[0]!.path);
  const filter = screen.getByLabelText<HTMLInputElement>("Filter files");
  await user.type(filter, "blue finch");
  await user.dblClick(screen.getByRole("button", { name: "Search file contents" }));
  expect(filter.value).toBe("blue finch");
  expect(api.searchWorkspace).toHaveBeenCalledTimes(1);
  await act(async () =>
    api.onSearchResults.mock.calls.at(-1)![0]({
      searchId: api.searchWorkspace.mock.calls[0]![0].searchId,
      done: true,
      limitHit: false,
      entries: [hit(api.files[0]!.path, "A blue finch")],
    }),
  );
  expect(screen.getByText("A blue finch")).toBeTruthy();
  rerender(modal([], 1));
  await screen.findByText("Files changed. Search again.");
  expect(screen.queryByText("A blue finch")).toBeNull();
  expect(filter.value).toBe("blue finch");
  expect(api.searchWorkspace).toHaveBeenCalledTimes(1);
});

it("checks visibility again before offering a search and explains an incomplete result", async () => {
  api.files = notes(1);
  api.listWorkspaceFiles.mockResolvedValueOnce({
    files: api.files,
    visibility: { status: "degraded" },
  });
  render(modal([]));
  await screen.findByText(api.files[0]!.path);
  const filter = screen.getByLabelText("Filter files");
  fireEvent.change(filter, { target: { value: "secret" } });
  await screen.findByText("Couldn’t check which files are visible.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  const search = await screen.findByRole("button", { name: "Search file contents" });
  await waitFor(() => expect(search.getAttribute("aria-disabled")).toBe("false"));
  expect(api.searchWorkspace).not.toHaveBeenCalled();
  fireEvent.click(search);
  await act(async () =>
    api.onSearchResults.mock.calls.at(-1)![0]({
      searchId: api.searchWorkspace.mock.calls[0]![0].searchId,
      done: true,
      limitHit: true,
      entries: [hit("unlisted.md", "Secret message")],
    }),
  );
  expect(screen.queryByText("Secret message")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("No visible files");
  expect(screen.getByRole("status").textContent).toContain("Try more specific words");
  fireEvent.change(filter, { target: { value: "x".repeat(1001) } });
  expect(screen.getByRole("status").textContent).toContain("1,000 characters. You entered 1001");
  expect(screen.queryByRole("button", { name: "Search file contents" })).toBeNull();
  expect(api.searchWorkspace).toHaveBeenCalledTimes(1);
});

it("retires content searches when the filter or file revision changes", async () => {
  api.files = notes(1);
  const { rerender } = render(modal([]));
  await screen.findByText(api.files[0]!.path);
  const filter = screen.getByLabelText("Filter files");
  const search = () =>
    fireEvent.click(screen.getByRole("button", { name: "Search file contents" }));
  fireEvent.change(filter, { target: { value: "finch" } });
  search();
  fireEvent.change(filter, { target: { value: "copper finch" } });
  expect(api.searchWorkspace).toHaveBeenCalledTimes(1);
  expect(api.cancelWorkspaceSearch).toHaveBeenCalledWith({
    searchId: api.searchWorkspace.mock.calls[0]![0].searchId,
  });
  search();
  const { searchId } = api.searchWorkspace.mock.calls[1]![0];
  const late = api.onSearchResults.mock.calls.at(-1)![0];
  rerender(modal([], 1));
  await act(async () =>
    late({
      searchId,
      done: true,
      limitHit: false,
      entries: [hit(api.files[0]!.path, "Previous revision")],
    }),
  );
  expect(api.cancelWorkspaceSearch).toHaveBeenCalledWith({ searchId });
  expect(api.searchWorkspace).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Previous revision")).toBeNull();
  await screen.findByText("Files changed. Search again.");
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
  api.files = notes(250);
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
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(250);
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
  api.files = notes(250);
  render(modal([]));
  await waitFor(() => expect(screen.getAllByTestId("home-file-row")).toHaveLength(200));

  const list = screen.getByRole("list").parentElement!;
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: 6400 });
  Object.defineProperty(list, "clientHeight", { configurable: true, value: 500 });
  list.scrollTop = 5700;
  fireEvent.scroll(list);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(250);

  // "note-0" matches every file, so the filtered list is still longer than 200.
  fireEvent.change(screen.getByLabelText("Filter files"), { target: { value: "note-0" } });
  expect(list.scrollTop).toBe(0);
  expect(screen.getAllByTestId("home-file-row")).toHaveLength(200);
  expect(screen.getByRole("button", { name: "Show more (50 more)" })).toBeTruthy();
});

it("creates an untitled note at the top of the home in one click and opens it", async () => {
  api.files = [
    { path: "Untitled.md", kind: "file" },
    { path: "notes/Untitled 2.md", kind: "file" },
  ];
  api.createWorkspaceFile.mockImplementation(async ({ relativePath }) => ({ path: relativePath }));
  const onOpenFile = vi.fn();
  render(modal([], 0, onOpenFile));
  await waitFor(() => expect(rowPaths()).toContain("Untitled.md"));

  const button = screen.getByTestId("home-new-note");
  api.createWorkspaceFile.mockRejectedValueOnce(new Error("The disk is full."));
  const shaken = recordShakes();
  fireEvent.click(button);
  await waitFor(() => expect(shaken).toEqual([button]));
  api.createWorkspaceFile.mockClear();
  fireEvent.click(button);
  await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("Untitled 2.md"));
  expect(api.createWorkspaceFile).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    relativePath: "Untitled 2.md",
    initialText: "",
    exclusive: true,
  });
});
