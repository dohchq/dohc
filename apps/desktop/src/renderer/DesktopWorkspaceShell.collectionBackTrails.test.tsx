// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceUiState } from "../ipc/bridgeContract";
import type { CollectionPageProps } from "./CollectionPage";
import { pruneCollectionBackTrails } from "./DesktopWorkspaceShell";
import { HISTORY_TAB_PATH, collectionTabPath } from "./workbench/workbenchState";
import { STORED_STATE, makeBridge, renderShell } from "./DesktopWorkspaceShell.testHarness";

vi.mock("./CollectionPage", () => ({
  CollectionPage: (props: CollectionPageProps) => (
    <div data-testid={`mock-collection-${props.collectionPath}`}>
      <output data-testid={`trail-${props.collectionPath}`}>
        {props.initialBackTrail?.map((item) => item.label).join(",") || "none"}
      </output>
      <button
        type="button"
        onClick={() => {
          props.onOpenRecordChange?.("alice");
          props.onBackTrailChange?.(
            [{ collectionPath: "Projects", recordId: "trip", label: "Trip" }],
            "alice",
          );
        }}
      >
        Save trail {props.collectionPath}
      </button>
      <button type="button" onClick={() => props.onOpenRecordChange?.("alice")}>
        Open alice {props.collectionPath}
      </button>
    </div>
  ),
}));

const peopleTab = collectionTabPath("People");
const projectsTab = collectionTabPath("Projects");

function renderCollectionShell(state: WorkspaceUiState) {
  const bridge = makeBridge(Promise.resolve(state));
  bridge.listWorkspaceFiles.mockResolvedValue({
    files: [
      { path: "b.md", kind: "file" },
      { path: "People/.collection.yaml", kind: "file" },
      { path: "Projects/.collection.yaml", kind: "file" },
    ],
    folders: ["People", "Projects"],
    visibility: { status: "ready", rules: [] },
  });
  bridge.listCollections.mockResolvedValue({
    collections: [
      { path: "People", objectId: "obj-people", status: "valid", reasons: [] },
      { path: "Projects", objectId: "obj-projects", status: "valid", reasons: [] },
    ],
    unclaimedDatasetFolders: [],
  });
  return { bridge, ...renderShell(bridge) };
}

describe("collectionBackTrails pruning", () => {
  it("prunes a Collection tab's back trail when the tab closes", async () => {
    renderCollectionShell({
      ...STORED_STATE,
      editorGroups: [{ id: "primary", tabs: [peopleTab, "b.md"], activeTab: peopleTab, size: 1 }],
    });

    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const primary = screen.getByTestId("editor-group-primary");
    fireEvent.click(await within(primary).findByRole("button", { name: "Save trail People" }));

    fireEvent.click(within(primary).getByRole("tab", { name: "b" }));
    fireEvent.click(within(primary).getByRole("tab", { name: "People" }));
    expect((await within(primary).findByTestId("trail-People")).textContent).toBe("Trip");

    fireEvent.click(within(primary).getByRole("button", { name: "Close People" }));
    await waitFor(() => expect(within(primary).queryByRole("tab", { name: "People" })).toBeNull());

    const explorer = screen.getByTestId("side-panel");
    fireEvent.click(await within(explorer).findByRole("treeitem", { name: "People" }));
    await within(primary).findByTestId("mock-collection-People");
    fireEvent.click(within(primary).getByRole("button", { name: "Open alice People" }));

    fireEvent.click(within(primary).getByRole("tab", { name: "b" }));
    fireEvent.click(within(primary).getByRole("tab", { name: "People" }));
    expect((await within(primary).findByTestId("trail-People")).textContent).toBe("none");
  });

  it("prunes a closed editor group's back trail while preserving trails in remaining groups", async () => {
    const { bridge } = renderCollectionShell({
      ...STORED_STATE,
      activeEditorGroup: "secondary",
      editorGroups: [
        { id: "primary", tabs: [projectsTab, peopleTab], activeTab: projectsTab, size: 0.5 },
        { id: "secondary", tabs: [peopleTab, "b.md"], activeTab: peopleTab, size: 0.5 },
      ],
    });

    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const primary = screen.getByTestId("editor-group-primary");
    const secondary = screen.getByTestId("editor-group-secondary");

    fireEvent.click(await within(primary).findByRole("button", { name: "Save trail Projects" }));
    fireEvent.click(await within(secondary).findByRole("button", { name: "Save trail People" }));

    bridge.showWorkbenchMenu.mockResolvedValueOnce("close-editor-group");
    fireEvent.contextMenu(within(secondary).getByRole("tab", { name: "People" }));
    await waitFor(() => expect(screen.queryByTestId("editor-group-secondary")).toBeNull());

    const uuidSpy = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("secondary" as `${string}-${string}-${string}-${string}-${string}`);
    bridge.showWorkbenchMenu.mockResolvedValueOnce("move-tab-to-new-group");
    try {
      fireEvent.contextMenu(within(primary).getByRole("tab", { name: "People" }));
      const recreated = await screen.findByTestId("editor-group-secondary");
      expect((await within(recreated).findByTestId("trail-People")).textContent).toBe("none");
    } finally {
      uuidSpy.mockRestore();
    }

    fireEvent.click(within(primary).getByRole("tab", { name: "Projects" }));
    expect((await within(primary).findByTestId("trail-Projects")).textContent).toBe("Trip");
  });

  it("prunes only entries whose group or Collection tab disappeared", () => {
    const trails = {
      "primary\0People": {
        recordId: "alice",
        trail: [{ collectionPath: "Projects", recordId: "trip", label: "Trip" }],
      },
      "secondary\0Projects": {
        recordId: "trip",
        trail: [{ collectionPath: "People", recordId: "alice", label: "Alice" }],
      },
    };
    const bothOpen = [
      { id: "primary", tabs: [{ path: peopleTab }], activeTab: peopleTab, size: 0.5 },
      { id: "secondary", tabs: [{ path: projectsTab }], activeTab: projectsTab, size: 0.5 },
    ];
    expect(pruneCollectionBackTrails(trails, bothOpen)).toBe(trails);

    const afterTabClose = pruneCollectionBackTrails(trails, [
      { id: "primary", tabs: [{ path: "b.md" }], activeTab: "b.md", size: 0.5 },
      { id: "secondary", tabs: [{ path: projectsTab }], activeTab: projectsTab, size: 0.5 },
    ]);
    expect(Object.keys(afterTabClose)).toEqual(["secondary\0Projects"]);

    const afterGroupClose = pruneCollectionBackTrails(trails, [
      { id: "primary", tabs: [{ path: peopleTab }], activeTab: peopleTab, size: 1 },
    ]);
    expect(Object.keys(afterGroupClose)).toEqual(["primary\0People"]);
  });
});

describe("tab menu", () => {
  it("offers a Collection tab's folder to copy, and nothing for a tab without one", async () => {
    const { bridge } = renderCollectionShell({
      ...STORED_STATE,
      editorGroups: [
        { id: "primary", tabs: [peopleTab, HISTORY_TAB_PATH], activeTab: peopleTab, size: 1 },
      ],
    });
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const primary = screen.getByTestId("editor-group-primary");

    bridge.showWorkbenchMenu.mockResolvedValueOnce("copy-path");
    fireEvent.contextMenu(within(primary).getByRole("tab", { name: "People" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("People"));
    expect(bridge.showWorkbenchMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: "tab", path: "People" }),
    );

    bridge.showWorkbenchMenu.mockResolvedValueOnce(null);
    fireEvent.contextMenu(within(primary).getByRole("tab", { name: "History" }));
    await waitFor(() => expect(bridge.showWorkbenchMenu).toHaveBeenCalledTimes(2));
    expect(bridge.showWorkbenchMenu).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ path: expect.anything() }),
    );
  });
});
