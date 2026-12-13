// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { useCollectionTableViews, type CollectionTableViewsState } from "./useCollectionTableViews";
import { deferred } from "../testing/deferred";
const backend = vi.hoisted(() => ({
  readWorkspaceText: vi.fn(),
  listWorkspaceFiles: vi.fn(),
  createWorkspaceFile: vi.fn(),
  writeWorkspaceText: vi.fn(),
}));
vi.mock("./bridge", () => ({ bridge: () => backend }));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dataset: DatasetDescription = {
  datasetId: id(1),
  name: "Entries",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: "Entries",
      fields: [
        {
          fieldId: id(3),
          name: "Status",
          type: "select",
          options: ["Pending", "Paid"],
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "read",
      label: "Read",
      kind: "read",
      tableId: id(2),
      readOnly: true,
      access: "owner",
      fieldIds: [id(3)],
    },
  ],
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  latest = null;
});

let latest: CollectionTableViewsState | null = null;
type HarnessProps = {
  workspaceId: string;
  dataset: DatasetDescription | null;
  tableId: string;
  onError(message: string, error: unknown, retry?: () => void): void;
  onNotice?(message: string, undo?: () => void): void;
  enabled?: boolean;
};
function Views(props: HarnessProps) {
  const views = useCollectionTableViews({ ...props, enabled: props.enabled ?? true });
  latest = views;
  if (!views) return <p>No saved views</p>;
  return (
    <>
      <output aria-label="Open view">{views.active?.viewId ?? ""}</output>
      <ul aria-label="Saved views">
        {views.list.map((view) => (
          <li key={view.viewId}>{view.name}</li>
        ))}
      </ul>
      <button disabled={views.busy} onClick={views.manage}>
        Views
      </button>
      {views.dialog}
    </>
  );
}
const ready = () =>
  waitFor(() =>
    expect((screen.getByRole("button", { name: "Views" }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
const openView = () => screen.getByLabelText("Open view").textContent;
const savedNames = () =>
  within(screen.getByRole("list", { name: "Saved views" }))
    .queryAllByRole("listitem")
    .map((item) => item.textContent);
/** The views file as the workspace holds it. A write must name the hash of what it replaces. */
function viewsFile() {
  const file = {
    text: null as string | null,
    version: 0,
    hash: () => String(file.version).padStart(64, "0"),
    views: () => JSON.parse(file.text!).views as Array<Record<string, unknown>>,
  };
  backend.readWorkspaceText.mockImplementation(async () => {
    if (file.text === null) throw Error("missing");
    return { text: file.text, contentHash: file.hash(), truncated: false };
  });
  backend.listWorkspaceFiles.mockResolvedValue({ files: [] });
  backend.createWorkspaceFile.mockImplementation(async (input) => {
    file.text = input.initialText;
    file.version++;
    return { path: input.relativePath };
  });
  backend.writeWorkspaceText.mockImplementation(async (input) => {
    if (input.expectedContentHash !== file.hash()) return { status: "conflict" };
    file.text = input.text;
    file.version++;
    return { status: "written", contentHash: file.hash() };
  });
  return file;
}

it("creates, reloads, renames, deletes and restores a source-backed filtered view", async () => {
  const file = viewsFile();
  const hashes: Array<string | undefined> = [];
  const write = backend.writeWorkspaceText.getMockImplementation()!;
  backend.writeWorkspaceText.mockImplementation(async (input) => {
    hashes.push(input.expectedContentHash);
    expect(input.expectedContentHash).toBe(file.hash());
    return write(input);
  });
  const props = { workspaceId: "w", dataset, tableId: id(2), onError: vi.fn() },
    first = render(<Views {...props} />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.click(screen.getByRole("button", { name: "Create view" }));
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Unpaid" } });
  fireEvent.change(screen.getByLabelText("Sort view by"), { target: { value: id(3) } });
  fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
  fireEvent.click(screen.getByRole("button", { name: "Save view" }));
  await screen.findByText("Choose a valid filter for Status.");
  expect(file.text).toBeNull();
  expect(screen.queryByRole("option", { name: "Empty" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "Pending" } });
  fireEvent.click(screen.getByRole("button", { name: "Save view" }));
  await screen.findByRole("button", { name: "Edit view Unpaid" });
  expect(file.views()[0]).toMatchObject({
    name: "Unpaid",
    filters: [{ fieldId: id(3), value: "Pending" }],
    sort: { fieldId: id(3), direction: "asc" },
  });
  expect(backend.createWorkspaceFile.mock.calls[0]![0].relativePath).toBe(
    `collection-views/${id(1)}/${id(2)}.json`,
  );
  first.unmount();
  render(<Views {...props} />);
  await waitFor(() => expect(openView()).toBe(file.views()[0]!.viewId));
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit view Unpaid" }));
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Needs payment" } });
  fireEvent.click(screen.getByRole("button", { name: "Save view" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete view Needs payment" }));
  fireEvent.click(await screen.findByRole("button", { name: "Undo view deletion" }));
  await screen.findByRole("button", { name: "Edit view Needs payment" });
  expect(props.onError).not.toHaveBeenCalled();
  expect(hashes).toHaveLength(3);
});
it("ignores a source response after leaving the workspace", async () => {
  const pending = deferred<{ text: string; contentHash: string; truncated: false }>();
  backend.readWorkspaceText.mockReturnValueOnce(pending.promise);
  const onError = vi.fn(),
    mounted = render(
      <Views workspaceId="old" dataset={dataset} tableId={id(2)} onError={onError} />,
    );
  const before = latest;
  mounted.unmount();
  await act(async () =>
    pending.resolve({
      text: JSON.stringify({
        formatVersion: 1,
        datasetId: id(1),
        tableId: id(2),
        views: [
          { viewId: id(7), name: "Late", kind: "table", search: "", filters: [], sort: null },
        ],
      }),
      contentHash: "a".repeat(64),
      truncated: false,
    }),
  );
  expect(latest).toBe(before);
  expect(latest?.list).toEqual([]);
  expect(onError).not.toHaveBeenCalled();
});

it("answers in words when the file changed elsewhere, and never writes over it", async () => {
  const file = viewsFile(),
    onError = vi.fn();
  render(<Views workspaceId="w" dataset={dataset} tableId={id(2)} onError={onError} />);
  await ready();
  await act(async () => {
    await latest!.create({ name: "Mine", kind: "table" });
  });
  const theirs = JSON.stringify({
    formatVersion: 1,
    datasetId: id(1),
    tableId: id(2),
    views: [{ viewId: id(9), name: "Theirs", kind: "table", search: "", filters: [], sort: null }],
  });
  file.text = theirs;
  file.version++;
  let answer: string | null = null;
  await act(async () => {
    answer = await latest!.create({ name: "Second", kind: "table" });
  });
  expect(answer).toBe("dohc could not save this view. The saved views changed elsewhere.");
  expect(file.text).toBe(theirs);
  // The popover shows the answer, so no toast repeats it.
  expect(onError).not.toHaveBeenCalled();
  expect(savedNames()).toEqual(["Theirs"]);
  expect(openView()).toBe("");
  await act(async () => {
    answer = await latest!.create({ name: "Second", kind: "table" });
  });
  expect(answer).toBeNull();
  expect(file.views().map((view) => view.name)).toEqual(["Theirs", "Second"]);
  await act(async () => {
    answer = await latest!.rename(id(9), "Renamed");
  });
  expect(answer).toBeNull();
  expect(file.views().map((view) => view.name)).toEqual(["Renamed", "Second"]);
  expect(onError).not.toHaveBeenCalled();
});
it("deletes a view with an Undo in its notice, which puts the view back after the page has closed", async () => {
  const file = viewsFile(),
    onError = vi.fn(),
    onNotice = vi.fn();
  const page = render(
    <Views
      workspaceId="w"
      dataset={dataset}
      tableId={id(2)}
      onError={onError}
      onNotice={onNotice}
    />,
  );
  await ready();
  await act(async () => {
    await latest!.create({ name: "Keep", kind: "table" });
  });
  await act(async () => {
    await latest!.create({ name: "Unpaid", kind: "table" });
  });
  const unpaid = file.views()[1]!;
  await act(async () => {
    latest!.remove(unpaid.viewId as string);
  });
  await waitFor(() =>
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(
      "Deleted the view Unpaid",
      expect.any(Function),
    ),
  );
  expect(file.views().map((view) => view.name)).toEqual(["Keep"]);
  expect(openView()).toBe("");
  expect(savedNames()).toEqual(["Keep"]);
  page.unmount();
  const read = file.hash();
  await act(async () => {
    (onNotice.mock.calls[0]![1] as () => void)();
  });
  await waitFor(() =>
    expect(file.views()).toEqual([expect.objectContaining({ name: "Keep" }), unpaid]),
  );
  expect(backend.writeWorkspaceText).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedContentHash: read }),
  );
  expect(onError).not.toHaveBeenCalled();
});
it("gives nothing and reads no file for someone who cannot save views, or before the Collection is read", async () => {
  viewsFile();
  const reader = render(
    <Views enabled={false} workspaceId="w" dataset={dataset} tableId={id(2)} onError={vi.fn()} />,
  );
  expect(screen.getByText("No saved views")).toBeTruthy();
  expect(latest).toBeNull();
  reader.unmount();
  render(<Views workspaceId="w" dataset={null} tableId={id(2)} onError={vi.fn()} />);
  expect(latest).toBeNull();
  expect(backend.readWorkspaceText).not.toHaveBeenCalled();
});
