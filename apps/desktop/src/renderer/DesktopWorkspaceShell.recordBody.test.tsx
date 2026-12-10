// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { useState } from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceUiState } from "../ipc/bridgeContract";
import type { CollectionPageProps } from "./CollectionPage";
import { deferred } from "../testing/deferred";
import { editorTabTestId } from "../testPins";
import { collectionTabPath } from "./workbench/workbenchState";
import {
  SHARE_VIEW,
  enterMarkdownSource,
  holdHistory,
  makeBridge,
  makeShareBridge,
  renderShell,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";

// The shell, its file view and the file's editor are real. The Collection's
// page stands aside: it shows what the shell kept for its record panel, draws
// the body the shell gives it for one record's file, and asks the shell to
// save that body before the record leaves the panel, as the page does.
// The file of the record the stand-in page shows open.
const shown = vi.hoisted(() => ({ path: "a.md" }));
beforeEach(() => {
  shown.path = "a.md";
});
vi.mock("./CollectionPage", () => ({
  CollectionPage: (props: CollectionPageProps) => {
    const [open, setOpen] = useState(true);
    const [asked, setAsked] = useState(false);
    const body = open ? props.renderRecordBody?.(shown.path) : null;
    // A body the page then asks the shell for and does not draw, as a render React throws away would.
    if (asked) props.renderRecordBody?.("b.md");
    return (
      <div data-testid="collection-page">
        <output aria-label="Open record">{props.initialOpenRecord ?? "none"}</output>
        <output aria-label="Panel width">{props.initialRecordPanelWidth}</output>
        <output aria-label="Record History">
          {props.onOpenRecordHistory ? "offered" : "none"}
        </output>
        <button onClick={() => props.onOpenRecordChange?.("rec_a")}>Open record a</button>
        <button onClick={() => props.onRecordPanelWidthChange?.(640)}>Widen the panel</button>
        <button
          onClick={() =>
            props.settleRecordBody?.(() => {
              setOpen(false);
              props.onOpenRecordChange?.(null);
            })
          }
        >
          Close the record
        </button>
        <button onClick={() => setAsked(true)}>Ask for a body and draw none</button>
        {open ? <aside aria-label="Record a">{body}</aside> : null}
      </div>
    );
  },
}));

const tasksTab = collectionTabPath("tasks");
const withTab: WorkspaceUiState = storedStateWithTabs([tasksTab, "b.md"], tasksTab);

function collectionShell(state: WorkspaceUiState = withTab) {
  const bridge = holdHistory(makeBridge(Promise.resolve(state)));
  bridge.listWorkspaceFiles.mockResolvedValue({
    visibility: { status: "ready", rules: [] },
    files: [
      { path: "a.md", kind: "file" },
      { path: "b.md", kind: "file" },
      { path: "tasks/collection.yaml", kind: "file" },
    ],
    folders: ["tasks"],
  });
  renderShell(bridge);
  const saved = () => bridge.setWorkspaceUiState.mock.calls.at(-1)?.[0].state;
  return { bridge, saved };
}
const record = () => screen.getByRole("complementary", { name: "Record a" });
const tab = () => screen.getByTestId(editorTabTestId(tasksTab));

async function typeInBody() {
  const user = userEvent.setup();
  await within(await screen.findByRole("complementary", { name: "Record a" })).findByTestId(
    "view-markdown",
  );
  const editor = await enterMarkdownSource(user, record());
  await user.type(editor, "Draft!");
  await waitFor(() =>
    expect(within(record()).getByTestId("markdown-save-state").dataset.state).toBe("saving"),
  );
  return { user, editor };
}

it.each([
  { place: "a share opened with View access", share: true, folder: "tasks" },
  {
    place: "a share received under shared-with-me",
    share: false,
    folder: "shared-with-me/sam/tasks",
  },
])("offers no edit in the body of a record in $place", async ({ share, folder }) => {
  shown.path = `${folder}/a.md`;
  const tab = collectionTabPath(folder);
  const bridge = holdHistory(
    share
      ? makeShareBridge(Promise.resolve(storedStateWithTabs([tab])))
      : makeBridge(Promise.resolve(storedStateWithTabs([tab]))),
  );
  bridge.listWorkspaceFiles.mockResolvedValue({
    visibility: { status: "ready", rules: [] },
    files: [
      { path: shown.path, kind: "file" },
      { path: `${folder}/collection.yaml`, kind: "file" },
    ],
    folders: folder.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/")),
  });
  renderShell(bridge, share ? SHARE_VIEW : undefined);
  await within(await screen.findByRole("complementary", { name: "Record a" })).findByTestId(
    "view-markdown",
  );
  const edit = await within(record()).findByTestId("markdown-edit-toggle");
  await waitFor(() => expect(within(record()).queryByTestId("markdown-open-state")).toBeNull());
  expect(edit.hasAttribute("disabled") || edit.getAttribute("aria-disabled") === "true").toBe(true);
  expect(record().querySelector('[contenteditable="true"]')).toBeNull();
  expect(within(record()).queryByRole("textbox")).toBeNull();
});

it("marks the Collection's tab unsaved for text typed in the body, saves it before the record leaves the panel, and keeps the record when it cannot be saved", async () => {
  const { bridge } = collectionShell();
  bridge.writeWorkspaceText = vi.fn(async () => {
    throw new Error("disk full");
  });
  const { editor } = await typeInBody();

  fireEvent.click(screen.getByRole("button", { name: "Close the record" }));
  await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalled());
  expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
    "dohc could not save this record's page. The record stays open.",
  );
  expect(editor.isConnected).toBe(true);
  expect(editor.textContent).toContain("Draft!");
  expect(await within(tab()).findByTestId("tab-dirty")).toBeTruthy();

  const save = deferred<{ status: "written"; contentHash: string }>();
  const write = vi.fn(() => save.promise);
  bridge.writeWorkspaceText = write;
  fireEvent.click(screen.getByRole("button", { name: "Close the record" }));
  await waitFor(() => expect(write).toHaveBeenCalled());
  expect(write.mock.calls[0]).toEqual([
    expect.objectContaining({ relativePath: "a.md", text: expect.stringContaining("Draft!") }),
  ]);
  expect(editor.isConnected).toBe(true);
  await act(async () => {
    save.resolve({ status: "written", contentHash: "b".repeat(64) });
    await save.promise;
  });
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "Record a" })).toBeNull());
  expect(within(tab()).queryByTestId("tab-dirty")).toBeNull();
});
