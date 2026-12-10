import { describe, expect, it } from "vitest";
import { SetWorkspaceUiStatePayload } from "../../ipc/bridgeContract";
import {
  parseTab,
  TAB_KINDS,
  activateTab,
  activeGroup,
  activeTabPath,
  adjacentTabPath,
  allTabs,
  clampAboutWidth,
  clampSidebarWidth,
  closeTab,
  closeEditorGroup,
  collectionTabPath,
  transactionalCollectionTabPath,
  createEditorGroupRight,
  defaultWorkbenchState,
  effectivePanelWidth,
  fitWorkbenchSidebars,
  DEFAULT_EDITOR_GROUP_ID,
  ABOUT_DEFAULT_WIDTH,
  ABOUT_MAX_WIDTH,
  ABOUT_MIN_WIDTH,
  HISTORY_TAB_PATH,
  VERSIONS_TAB_PATH,
  CHATS_TAB_PATH,
  chatTabPath,
  momentDiffTabPath,
  versionCompareTabPath,
  GRAPH_TAB_PATH,
  HOME_TAB_PATH,
  moveTab,
  newPageTabPath,
  openMomentDiff,
  openTab,
  openTabInBackground,
  openTabOnce,
  openTabBeside,
  openTabToRight,
  parseUiState,
  pruneMissingRestoredTabs,
  serializeUiState,
  setDirectTabName,
  MAX_DIRECT_NAMES,
  setSidebarWidth,
  setAboutWidth,
  setView,
  showView,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  toggleAbout,
  toggleSidebar,
  MAX_EDITOR_GROUPS,
  MAX_OPEN_RECORD_CHARS,
  MAX_OPEN_TABS,
  MAX_COLLECTION_VIEWS,
  MAX_EXPANDED_FOLDERS,
  MAX_PINNED_PATHS,
  MAX_RECENT_FILES,
  mergeSavedTabs,
  recordRecentFile,
  setCollectionActiveView,
  setCollectionOpenRecord,
  setRecordPanelWidth,
  RECORD_PANEL_DEFAULT_WIDTH,
  RECORD_PANEL_MAX_WIDTH,
  RECORD_PANEL_MIN_WIDTH,
  recordClosedTabs,
  remapClosedTabs,
  remapWorkbenchPaths,
  reopenClosedTabs,
  replaceTab,
  tabFilePath,
  resizeEditorGroups,
  setFolderExpanded,
  siteTabPath,
  moveTabToGroup,
  moveTabToNewGroup,
  focusEditorGroup,
  toggleFolderExpanded,
  togglePinned,
  type ClosedTabs,
  type WorkbenchState,
} from "./workbenchState";

describe("openTabToRight", () => {
  const app = siteTabPath("app");
  const table = transactionalCollectionTabPath("inventory/dataset.json", "inventory");

  it("adds a group without moving the app or changing the active group", () => {
    const initial = openTab(openTab(defaultWorkbenchState(), "draft.md"), app);
    const source = activeGroup(initial);
    const next = openTabToRight(initial, source.id, table, "right");
    expect(next.activeEditorGroup).toBe(source.id);
    expect(next.editorGroups).toEqual([
      { ...source, size: source.size / 2 },
      { id: "right", activeTab: table, tabs: [{ path: table }], size: source.size / 2 },
    ]);
    expect(next.editorGroups[0]!.tabs).toBe(source.tabs);
  });

  it("keeps all tabs and shows an existing tab at the limit", () => {
    const initial = openTab(defaultWorkbenchState(), app);
    const source = activeGroup(initial).id;
    const beside = openTabToRight(initial, source, table, "right");
    const full = Array.from(
      { length: MAX_OPEN_TABS - 2 },
      (_, index) => `draft-${index}.md`,
    ).reduce((state, path) => openTab(state, path, "right"), beside);
    expect(allTabs(full)).toHaveLength(MAX_OPEN_TABS);
    expect(openTabToRight(full, source, "another.md", "unused")).toBe(full);
    const reopened = openTabToRight(full, source, table, "unused");
    expect(reopened.activeEditorGroup).toBe(full.activeEditorGroup);
    expect(reopened.editorGroups[1]!.activeTab).toBe(table);
    expect(allTabs(reopened)).toEqual(allTabs(full));
    expect(openTabToRight(reopened, source, table, "unused")).toBe(reopened);
  });

  it("opens a chat beside the app, moving it from the group that held it", () => {
    const chat = chatTabPath({ kind: "channel", id: "nova" });
    const initial = openTab(openTab(defaultWorkbenchState(), chat), app);
    const source = activeGroup(initial);
    const next = openTabToRight(initial, source.id, chat, "right");
    expect(next.activeEditorGroup).toBe(source.id);
    expect(next.editorGroups).toEqual([
      { ...source, tabs: [{ path: app }], size: source.size / 2 },
      { id: "right", activeTab: chat, tabs: [{ path: chat }], size: source.size / 2 },
    ]);
    expect(openTabToRight(next, source.id, chat, "unused")).toBe(next);
  });
});

function withTabs(...paths: string[]): WorkbenchState {
  return paths.reduce((state, path) => openTab(state, path), defaultWorkbenchState());
}

// The tabs each group showed before are not saved, so a restored state has none.
function unsaved(state: WorkbenchState): WorkbenchState {
  const editorGroups = state.editorGroups.map(({ previous: _previous, ...group }) => group);
  return { ...state, editorGroups: editorGroups as WorkbenchState["editorGroups"] };
}

describe("openTabBeside", () => {
  const app = siteTabPath("apps/trip");

  it("splits a lone group into an empty right group without copying the tab the left one shows", () => {
    const initial = withTabs("notes/a.md");
    const next = openTabBeside(initial, "notes/b.md", "right");
    expect(next.activeEditorGroup).toBe("right");
    expect(next.editorGroups).toEqual([
      { ...initial.editorGroups[0]!, size: 0.5 },
      { id: "right", tabs: [{ path: "notes/b.md" }], activeTab: "notes/b.md", size: 0.5 },
    ]);
  });

  it("opens in the group already right of the source and leaves the source showing its tab", () => {
    const split = openTabBeside(withTabs("notes/a.md"), "notes/b.md", "right");
    const left = focusEditorGroup(split, DEFAULT_EDITOR_GROUP_ID);
    const next = openTabBeside(left, "notes/c.md", "unused");
    expect(next.editorGroups.map((group) => group.id)).toEqual([DEFAULT_EDITOR_GROUP_ID, "right"]);
    expect(next.editorGroups[0]!.activeTab).toBe("notes/a.md");
    expect(next.editorGroups[1]!.tabs.map((tab) => tab.path)).toEqual(["notes/b.md", "notes/c.md"]);
    expect(next.editorGroups[1]!.activeTab).toBe("notes/c.md");
    expect(next.activeEditorGroup).toBe("right");
    // A tab already open there is shown, not opened twice.
    const again = openTabBeside(focusEditorGroup(next, DEFAULT_EDITOR_GROUP_ID), "notes/b.md", "x");
    expect(again.editorGroups[1]!.tabs).toHaveLength(2);
    expect(again.editorGroups[1]!.activeTab).toBe("notes/b.md");
  });

  it("splits beside a named source group rather than the focused one", () => {
    const split = openTabBeside(withTabs("notes/a.md"), "notes/b.md", "right");
    const next = openTabBeside(split, "notes/c.md", "far-right", "right");
    expect(next.editorGroups.map((group) => group.id)).toEqual([
      DEFAULT_EDITOR_GROUP_ID,
      "right",
      "far-right",
    ]);
    expect(next.editorGroups[1]!.activeTab).toBe("notes/b.md");
    expect(next.editorGroups[2]!.activeTab).toBe("notes/c.md");
  });

  it("moves an app open in another group, since an app is open once", () => {
    const initial = withTabs("notes/a.md", app);
    const left = {
      ...initial,
      editorGroups: [{ ...initial.editorGroups[0]!, activeTab: "notes/a.md" }],
    };
    const next = openTabBeside(left, app, "right");
    expect(next.editorGroups[0]!.tabs.map((tab) => tab.path)).toEqual(["notes/a.md"]);
    expect(next.editorGroups[0]!.activeTab).toBe("notes/a.md");
    expect(next.editorGroups[1]!.tabs).toEqual([{ path: app }]);
    expect(next.editorGroups[1]!.activeTab).toBe(app);
    expect(allTabs(next).filter((tab) => tab.path === app)).toHaveLength(1);
  });

  it("refuses an unknown source group or an unusable new group id", () => {
    const initial = withTabs("notes/a.md");
    expect(openTabBeside(initial, "notes/b.md", "right", "missing")).toBe(initial);
    expect(openTabBeside(initial, "notes/b.md", "")).toBe(initial);
    expect(openTabBeside(initial, "notes/b.md", DEFAULT_EDITOR_GROUP_ID)).toBe(initial);
  });

  it("makes room at the tab limit without closing a tab a group shows", () => {
    const full = Array.from({ length: MAX_OPEN_TABS }, (_, index) => `draft-${index}.md`).reduce(
      (state, path) => openTab(state, path),
      defaultWorkbenchState(),
    );
    const next = openTabBeside(full, "another.md", "right");
    expect(allTabs(next)).toHaveLength(MAX_OPEN_TABS);
    expect(next.editorGroups[0]!.activeTab).toBe(`draft-${MAX_OPEN_TABS - 1}.md`);
    expect(next.editorGroups[1]!.activeTab).toBe("another.md");
  });
});

describe("tabs", () => {
  it("finds the next and previous tab in a group, wrapping at the ends", () => {
    const group = activeGroup(
      activateTab(withTabs("a.md", "b.md", "c.md"), DEFAULT_EDITOR_GROUP_ID, "a.md"),
    );
    expect(adjacentTabPath(group, 1)).toBe("b.md");
    expect(adjacentTabPath(group, -1)).toBe("c.md");
    expect(adjacentTabPath({ ...group, activeTab: "c.md" }, 1)).toBe("a.md");
    expect(adjacentTabPath({ ...group, activeTab: null }, 1)).toBe("a.md");
    expect(adjacentTabPath({ ...group, activeTab: null }, -1)).toBe("c.md");
    expect(adjacentTabPath({ ...group, tabs: [], activeTab: null }, 1)).toBeNull();
  });

  it("starts with one focused empty editor group", () => {
    const state = defaultWorkbenchState();
    expect(state.editorGroups).toEqual([
      { id: DEFAULT_EDITOR_GROUP_ID, tabs: [], activeTab: null, size: 1 },
    ]);
    expect(activeGroup(state).id).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(activeTabPath(state)).toBeNull();
  });

  it("openTab appends and activates; re-opening never duplicates", () => {
    const state = withTabs("a.md", "b.md", "a.md");
    expect(allTabs(state).map((tab) => tab.path)).toEqual(["a.md", "b.md"]);
    expect(activeTabPath(state)).toBe("a.md");
  });

  it("openTab of the already-active tab is a no-op (same reference)", () => {
    const state = withTabs("a.md");
    expect(openTab(state, "a.md")).toBe(state);
  });

  it("points the group's one diff tab at each change History opens, in its place", () => {
    let state = openMomentDiff(withTabs("a.md"), "m-1");
    state = openTab(state, "b.md");
    state = openMomentDiff(state, "m-2");
    expect(allTabs(state).map((tab) => tab.path)).toEqual([
      "a.md",
      momentDiffTabPath("m-2"),
      "b.md",
    ]);
    expect(activeTabPath(state)).toBe(momentDiffTabPath("m-2"));
    state = openTab(state, "b.md");
    expect(openMomentDiff(state, "m-2")).toEqual(
      activateTab(state, DEFAULT_EDITOR_GROUP_ID, momentDiffTabPath("m-2")),
    );
  });

  it("reuses the active diff tab first, and keeps another group's diff tab", () => {
    let state = moveTabToNewGroup(
      withTabs(momentDiffTabPath("left"), "a.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "a.md",
      "right",
    );
    const right = state.activeEditorGroup;
    state = openMomentDiff(state, "m-1");
    expect(state.editorGroups.map((group) => group.tabs.map((tab) => tab.path))).toEqual([
      [momentDiffTabPath("left")],
      ["a.md", momentDiffTabPath("m-1")],
    ]);
    state = openTab(state, momentDiffTabPath("m-2"), right);
    state = openMomentDiff(state, "m-3", right);
    expect(activeGroup(state).tabs.map((tab) => tab.path)).toEqual([
      "a.md",
      momentDiffTabPath("m-1"),
      momentDiffTabPath("m-3"),
    ]);
  });

  it("openTab at the cap drops the oldest tab instead of refusing", () => {
    let state = defaultWorkbenchState();
    for (let i = 0; i < MAX_OPEN_TABS; i++) state = openTab(state, `f${i}.md`);
    state = openTab(state, "new.md");
    expect(allTabs(state)).toHaveLength(MAX_OPEN_TABS);
    expect(allTabs(state)[0].path).toBe("f1.md");
    expect(activeTabPath(state)).toBe("new.md");
  });

  it("openTab at the cap never evicts the active tab (the only one that can hold a dirty draft)", () => {
    let state = defaultWorkbenchState();
    for (let i = 0; i < MAX_OPEN_TABS; i++) state = openTab(state, `f${i}.md`);
    // Make the oldest tab the active one — the naive evict-index-0 would
    // drop the exact tab whose mounted editor may hold an unsaved draft.
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "f0.md");
    state = openTab(state, "new.md");
    expect(allTabs(state)).toHaveLength(MAX_OPEN_TABS);
    expect(allTabs(state).some((tab) => tab.path === "f0.md")).toBe(true);
    expect(allTabs(state).some((tab) => tab.path === "f1.md")).toBe(false);
    expect(activeTabPath(state)).toBe("new.md");
  });

  it("never evicts an active tab from any editor group", () => {
    let state = withTabs("left-active.md", "move-right.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "move-right.md", "right");
    for (let i = 0; allTabs(state).length < MAX_OPEN_TABS; i++) {
      state = openTab(state, `f${i}.md`, DEFAULT_EDITOR_GROUP_ID);
    }
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "left-active.md");
    state = openTab(state, "new.md", DEFAULT_EDITOR_GROUP_ID);
    expect(allTabs(state).some((tab) => tab.path === "left-active.md")).toBe(true);
    expect(allTabs(state).some((tab) => tab.path === "move-right.md")).toBe(true);
    expect(activeTabPath(state)).toBe("new.md");
  });

  it("splits a tab right, focuses the new group, and normalizes both sizes", () => {
    const original = withTabs("a.md", "b.md");
    const moved = original.editorGroups[0].tabs[1];
    const state = moveTabToNewGroup(original, DEFAULT_EDITOR_GROUP_ID, "b.md", "right");
    expect(state.editorGroups.map((group) => group.id)).toEqual([DEFAULT_EDITOR_GROUP_ID, "right"]);
    expect(state.editorGroups.map((group) => group.size)).toEqual([0.5, 0.5]);
    expect(state.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["a.md"]);
    expect(state.editorGroups[1].tabs[0]).toBe(moved);
    expect(state.activeEditorGroup).toBe("right");
    expect(activeTabPath(state)).toBe("b.md");
  });

  it("copies the active tab into a focused group right without hiding the source", () => {
    const original = withTabs("a.md");
    const state = createEditorGroupRight(original, DEFAULT_EDITOR_GROUP_ID, "right");
    expect(state.editorGroups.map((group) => group.id)).toEqual([DEFAULT_EDITOR_GROUP_ID, "right"]);
    expect(state.editorGroups[0].activeTab).toBe("a.md");
    expect(state.editorGroups[1]).toMatchObject({
      tabs: [{ path: "a.md" }],
      activeTab: "a.md",
    });
    expect(state.editorGroups[1].tabs[0]).not.toBe(original.editorGroups[0].tabs[0]);
    expect(state.activeEditorGroup).toBe("right");
  });

  it("keeps the current tab focused when a delayed split completes", () => {
    const original: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups: [
        { id: "left", tabs: [{ path: "a.md" }], activeTab: "a.md", size: 0.5 },
        { id: "right", tabs: [{ path: "b.md" }], activeTab: "b.md", size: 0.5 },
      ],
      activeEditorGroup: "right",
    };

    const state = createEditorGroupRight(original, "left", "split", "preserve");

    expect(state.editorGroups.map((group) => group.id)).toEqual(["left", "split", "right"]);
    expect(state.activeEditorGroup).toBe("right");
    expect(activeTabPath(state)).toBe("b.md");
  });

  it("keeps the current tab focused when a delayed move creates a group", () => {
    const original = withTabs("a.md", "b.md");

    const state = moveTabToNewGroup(original, DEFAULT_EDITOR_GROUP_ID, "a.md", "right", "preserve");

    expect(state.editorGroups[0].activeTab).toBe("b.md");
    expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(state.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["a.md"]);
  });

  it("keeps a delayed move within the group cap when an empty group gained focus", () => {
    const editorGroups = Array.from({ length: MAX_OPEN_TABS }, (_, index) => ({
      id: `group-${index}`,
      tabs: [{ path: `file-${index}.md` }],
      activeTab: `file-${index}.md`,
      size: 1 / MAX_EDITOR_GROUPS,
    }));
    const state: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups: [
        ...editorGroups,
        {
          id: "focused-empty",
          tabs: [],
          activeTab: null,
          size: 1 / MAX_EDITOR_GROUPS,
        },
      ],
      activeEditorGroup: "focused-empty",
    };

    const moved = moveTabToNewGroup(state, "group-0", "file-0.md", "delayed-split", "preserve");

    expect(moved.editorGroups).toHaveLength(MAX_EDITOR_GROUPS);
    expect(moved.editorGroups.some((group) => group.id === "group-0")).toBe(false);
    expect(moved.editorGroups.find((group) => group.id === "delayed-split")).toMatchObject({
      tabs: [{ path: "file-0.md" }],
      activeTab: "file-0.md",
    });
    expect(allTabs(moved)).toHaveLength(MAX_OPEN_TABS);
    expect(new Set(allTabs(moved).map((tab) => tab.path))).toEqual(
      new Set(Array.from({ length: MAX_OPEN_TABS }, (_, index) => `file-${index}.md`)),
    );
    expect(moved.activeEditorGroup).toBe("focused-empty");
    expect(activeTabPath(moved)).toBeNull();
    expect(moved.editorGroups.reduce((sum, group) => sum + group.size, 0)).toBeCloseTo(1);
    expect(serializeUiState(moved).editorGroups).toHaveLength(MAX_EDITOR_GROUPS);
  });

  it("keeps the destination tab focused when a delayed cross-group move completes", () => {
    const original: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups: [
        { id: "left", tabs: [{ path: "a.md" }], activeTab: "a.md", size: 0.5 },
        {
          id: "right",
          tabs: [{ path: "b.md" }, { path: "c.md" }],
          activeTab: "c.md",
          size: 0.5,
        },
      ],
      activeEditorGroup: "right",
    };

    const state = moveTabToGroup(original, "left", "right", "a.md", 0, "preserve");

    expect(state.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(state.editorGroups[1].activeTab).toBe("c.md");
    expect(state.activeEditorGroup).toBe("right");
    expect(state.editorGroups[0].tabs).toEqual([]);
  });

  it("keeps distinct chat tabs and focuses the existing owner across groups", () => {
    const channel = chatTabPath({ kind: "channel", id: "channel/with spaces" });
    const dm = chatTabPath({ kind: "dm", id: "dm-id" });
    let state = withTabs(CHATS_TAB_PATH, channel, "a.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "a.md", "right");
    state = openTab(state, dm, "right");
    state = openTab(state, channel, "right");
    expect(
      allTabs(state)
        .filter((tab) => parseTab(tab.path)?.kind === "chat")
        .map((tab) => tab.path),
    ).toEqual([CHATS_TAB_PATH, channel, dm]);
    expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(parseTab(channel)).toMatchObject({
      kind: "chat",
      target: { kind: "channel", id: "channel/with spaces" },
    });
    const restored = parseUiState(serializeUiState(state));
    expect(allTabs(restored).map((tab) => tab.path)).toEqual(allTabs(state).map((tab) => tab.path));
    expect(
      SetWorkspaceUiStatePayload.safeParse({
        workspaceId: "workspace",
        state: serializeUiState(state),
      }).success,
    ).toBe(true);
  });

  it("goes to the open Versions tab from another group instead of opening a second", () => {
    let state = withTabs(VERSIONS_TAB_PATH, "a.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "a.md", "right");
    expect(state.activeEditorGroup).toBe("right");
    state = openTabOnce(state, VERSIONS_TAB_PATH);
    expect(allTabs(state).filter((tab) => tab.path === VERSIONS_TAB_PATH)).toHaveLength(1);
    expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(state.editorGroups[0].activeTab).toBe(VERSIONS_TAB_PATH);
    state = closeTab(state, DEFAULT_EDITOR_GROUP_ID, VERSIONS_TAB_PATH);
    state = openTabOnce(state, VERSIONS_TAB_PATH, "right");
    expect(state.editorGroups.find((group) => group.id === "right")?.activeTab).toBe(
      VERSIONS_TAB_PATH,
    );
  });

  it("opens a tab in the background, leaving the shown tab and focused group as they were", () => {
    const collection = transactionalCollectionTabPath("trip/dataset.json", "budget");
    const form = siteTabPath("apps/trip-form");
    let state = withTabs("a.md", collection);
    state = openTabInBackground(state, form);
    expect(activeGroup(state).tabs.map((tab) => tab.path)).toEqual(["a.md", collection, form]);
    expect(activeTabPath(state)).toBe(collection);
    expect(openTabInBackground(state, form)).toEqual(state);

    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "a.md", "right");
    state = openTabInBackground(state, siteTabPath("apps/other"), DEFAULT_EDITOR_GROUP_ID);
    expect(state.activeEditorGroup).toBe("right");
    expect(state.editorGroups[0].activeTab).toBe(collection);
    expect(openTabInBackground(defaultWorkbenchState(), form).editorGroups[0].activeTab).toBe(form);
  });

  it("opens Home once across groups and closes it like any tab", () => {
    let state = withTabs(HOME_TAB_PATH, "a.md", "b.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "b.md", "right");
    state = openTabOnce(state, HOME_TAB_PATH);
    expect(allTabs(state).filter((tab) => tab.path === HOME_TAB_PATH)).toHaveLength(1);
    expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(activeTabPath(state)).toBe(HOME_TAB_PATH);

    state = closeTab(state, DEFAULT_EDITOR_GROUP_ID, HOME_TAB_PATH);
    expect(state.editorGroups[0]).toMatchObject({ tabs: [{ path: "a.md" }], activeTab: "a.md" });
    // Closing the last tab leaves the canvas without inserting a Home tab.
    state = closeTab(state, DEFAULT_EDITOR_GROUP_ID, "a.md");
    expect(state.editorGroups[0]).toMatchObject({ tabs: [], activeTab: null });
    const reopened = openTabOnce(withTabs(HOME_TAB_PATH, "a.md"), HOME_TAB_PATH);
    expect(
      ["a.md", HOME_TAB_PATH].reduce(
        (next, path) => closeTab(next, DEFAULT_EDITOR_GROUP_ID, path),
        reopened,
      ).editorGroups[0].tabs,
    ).toEqual([]);
    expect(parseUiState(serializeUiState(reopened))).toEqual(unsaved(reopened));
  });

  it("keeps Chats in its existing editor group", () => {
    let state = withTabs(CHATS_TAB_PATH, "a.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "a.md", "right");

    state = openTab(state, CHATS_TAB_PATH, "right");

    expect(allTabs(state).filter((tab) => tab.path === CHATS_TAB_PATH)).toHaveLength(1);
    expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(activeTabPath(state)).toBe(CHATS_TAB_PATH);
  });

  it.each([
    ["Chats", CHATS_TAB_PATH],
    ["site preview", siteTabPath("client-portal")],
  ])("splits %s by moving it to the new group on the right", (_label, path) => {
    const state = createEditorGroupRight(withTabs("a.md", path), DEFAULT_EDITOR_GROUP_ID, "split");

    expect(
      state.editorGroups.map((group) => [group.id, group.tabs.map((tab) => tab.path)]),
    ).toEqual([
      [DEFAULT_EDITOR_GROUP_ID, ["a.md"]],
      ["split", [path]],
    ]);
    expect(state.activeEditorGroup).toBe("split");
    expect(activeTabPath(state)).toBe(path);
  });

  it.each([["site preview", siteTabPath("client-portal"), "tab://app/%63lient-portal"]])(
    "keeps a process-owning %s in its existing editor group",
    (_label, path, alias) => {
      let state = withTabs(path, "a.md");
      state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "a.md", "right");

      state = openTab(state, alias, "right");

      expect(allTabs(state).filter((tab) => tab.path === path)).toHaveLength(1);
      expect(allTabs(state).some((tab) => tab.path === alias)).toBe(false);
      expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
      expect(activeTabPath(state)).toBe(path);
    },
  );

  it("repeated single-tab splits replace the obsolete empty drop target", () => {
    let state = moveTabToNewGroup(withTabs("a.md"), DEFAULT_EDITOR_GROUP_ID, "a.md", "right-1");
    expect(state.editorGroups.map((group) => group.id)).toEqual([
      DEFAULT_EDITOR_GROUP_ID,
      "right-1",
    ]);

    state = moveTabToNewGroup(state, "right-1", "a.md", "right-2");
    expect(state.editorGroups.map((group) => group.id)).toEqual(["right-1", "right-2"]);
    expect(state.editorGroups.filter((group) => group.tabs.length === 0)).toHaveLength(1);
    expect(state.editorGroups.reduce((sum, group) => sum + group.size, 0)).toBe(1);
  });

  it("opens the same path once per group and focuses the requested group", () => {
    let state = moveTabToNewGroup(
      withTabs("a.md", "b.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "b.md",
      "right",
    );
    state = focusEditorGroup(state, DEFAULT_EDITOR_GROUP_ID);
    state = openTab(state, "b.md");
    expect(allTabs(state).filter((tab) => tab.path === "b.md")).toHaveLength(2);
    expect(state.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["a.md", "b.md"]);
    expect(state.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["b.md"]);
    expect(state.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(openTab(state, "b.md")).toBe(state);
  });

  it("evicts an inactive tab instance even when its path is active elsewhere", () => {
    const editorGroups = Array.from({ length: MAX_OPEN_TABS / 2 }, (_, index) => ({
      id: `group-${index}`,
      tabs: [
        { path: `file-${index}.md` },
        { path: `file-${(index + 1) % (MAX_OPEN_TABS / 2)}.md` },
      ],
      activeTab: `file-${index}.md`,
      size: 2 / MAX_OPEN_TABS,
    }));
    const state: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups,
      activeEditorGroup: "group-0",
    };
    const next = openTab(state, "new.md", "group-0");
    expect(allTabs(next)).toHaveLength(MAX_OPEN_TABS);
    expect(next.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["file-0.md", "new.md"]);
    expect(next.editorGroups[1].activeTab).toBe("file-1.md");
  });

  it("returns the same state when every group has one active tab at the cap", () => {
    const editorGroups = Array.from({ length: MAX_OPEN_TABS }, (_, index) => ({
      id: `group-${index}`,
      tabs: [{ path: `file-${index}.md` }],
      activeTab: `file-${index}.md`,
      size: 1 / MAX_OPEN_TABS,
    }));
    const state: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups,
      activeEditorGroup: "group-0",
    };

    expect(openTab(state, "new.md", "group-0")).toBe(state);
  });

  it("splits at the tab cap by evicting the oldest inactive tab instance", () => {
    let state = defaultWorkbenchState();
    for (let index = 0; index < MAX_OPEN_TABS; index++) {
      state = openTab(state, `file-${index}.md`);
    }
    const active = state.editorGroups[0].tabs.at(-1)!;
    const split = createEditorGroupRight(state, DEFAULT_EDITOR_GROUP_ID, "right");
    expect(allTabs(split)).toHaveLength(MAX_OPEN_TABS);
    expect(split.editorGroups[0].tabs.some((tab) => tab.path === "file-0.md")).toBe(false);
    expect(split.editorGroups[1].tabs[0].path).toBe(active.path);
    expect(split.editorGroups[1].tabs[0]).not.toBe(active);
  });

  it("moves a tab between groups, repairs focus, and inserts at the drop slot", () => {
    let state = withTabs("a.md", "b.md", "c.md", "d.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "d.md", "right");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "b.md");
    const moved = state.editorGroups[0].tabs[1];
    const next = moveTabToGroup(state, DEFAULT_EDITOR_GROUP_ID, "right", "b.md", 0);
    expect(next.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["a.md", "c.md"]);
    expect(next.editorGroups[0].activeTab).toBe("c.md");
    expect(next.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["b.md", "d.md"]);
    expect(next.editorGroups[1].tabs[0]).toBe(moved);
    expect(next.editorGroups[1].activeTab).toBe("b.md");
    expect(next.activeEditorGroup).toBe("right");
  });

  it("moves onto an existing destination copy without duplicating it", () => {
    const split = createEditorGroupRight(withTabs("a.md"), DEFAULT_EDITOR_GROUP_ID, "right");
    const destination = split.editorGroups[1].tabs[0];
    const next = moveTabToGroup(split, DEFAULT_EDITOR_GROUP_ID, "right", "a.md", 1);
    expect(next.editorGroups[0]).toMatchObject({ tabs: [], activeTab: null });
    expect(next.editorGroups[1].tabs).toEqual([destination]);
    expect(next.activeEditorGroup).toBe("right");
  });

  it("resizes adjacent groups without changing their combined size", () => {
    const state = moveTabToNewGroup(
      withTabs("a.md", "b.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "b.md",
      "right",
    );
    const resized = resizeEditorGroups(state, DEFAULT_EDITOR_GROUP_ID, "right", 0.3);
    expect(resized.editorGroups.map((group) => group.size)).toEqual([0.3, 0.7]);
    expect(resizeEditorGroups(state, "right", DEFAULT_EDITOR_GROUP_ID, 0.3)).toBe(state);
    expect(
      resizeEditorGroups(state, DEFAULT_EDITOR_GROUP_ID, "right", 0).editorGroups.map(
        (group) => group.size,
      ),
    ).toEqual([0.05, 0.95]);
  });

  it("closes a group, normalizes survivors, and never removes the last group", () => {
    const state = moveTabToNewGroup(
      withTabs("a.md", "b.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "b.md",
      "right",
    );
    const closed = closeEditorGroup(state, "right");
    expect(closed.editorGroups).toHaveLength(1);
    expect(closed.editorGroups[0].size).toBe(1);
    expect(closed.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
    expect(closeEditorGroup(closed, DEFAULT_EDITOR_GROUP_ID)).toBe(closed);
  });

  it("recognizes history as a virtual workbench tab", () => {
    expect(parseTab(HISTORY_TAB_PATH).kind).toBe("history");
    expect(TAB_KINDS[parseTab(HISTORY_TAB_PATH).kind].virtual).toBe(true);
    expect(TAB_KINDS[parseTab("notes/today.md").kind].virtual).toBe(false);
  });

  it("recognizes chats as a virtual workbench tab", () => {
    expect(parseTab(CHATS_TAB_PATH).kind).toBe("chat");
    expect(parseTab("tab://chats/extra").kind).toBe("removed");
    expect(parseTab(null)).toBeNull();
    expect(TAB_KINDS[parseTab(CHATS_TAB_PATH).kind].virtual).toBe(true);
  });

  it("recognizes engine moment diffs by their encoded moment id", () => {
    const path = momentDiffTabPath("moment id/with strange chars");
    expect(parseTab(path).kind).toBe("momentDiff");
    expect(TAB_KINDS[parseTab(path).kind].virtual).toBe(true);
    expect(parseTab(path)).toEqual({
      kind: "momentDiff",
      path,
      momentId: "moment id/with strange chars",
    });
    expect(parseTab("tab://moment-diff/")).toEqual({
      kind: "momentDiff",
      path: "tab://moment-diff/",
      momentId: null,
    });
    expect(parseTab("tab://moment-diff/%ZZ")).toEqual({
      kind: "momentDiff",
      path: "tab://moment-diff/%ZZ",
      momentId: null,
    });
    expect(parseTab("notes/today.md")).toEqual({ kind: "file", path: "notes/today.md" });
    expect(parseTab(null)).toBeNull();
  });

  it("recognizes collections as virtual tabs with encoded folder paths", () => {
    const path = collectionTabPath("projects/road trips");
    expect(parseTab(path).kind).toBe("collection");
    expect(TAB_KINDS[parseTab(path).kind].virtual).toBe(true);
    expect(parseTab(path)).toEqual({
      kind: "collection",
      path,
      collectionPath: "projects/road trips",
    });
    expect(TAB_KINDS.collection.title(parseTab(path))).toBe("road trips");
    expect(TAB_KINDS.collection.tooltip(parseTab(path))).toBe("projects/road trips");
    expect(TAB_KINDS.collection.explorerTitle(parseTab(path))).toBe("road trips");
    for (const name of ["100% done", "a%zz"]) {
      const literal = parseTab(collectionTabPath(`projects/${name}`));
      expect(TAB_KINDS.collection.title(literal)).toBe(name);
      expect(TAB_KINDS.collection.tooltip(literal)).toBe(`projects/${name}`);
    }
    expect(parseTab("tab://collection/")).toEqual({
      kind: "collection",
      path: "tab://collection/",
      collectionPath: null,
    });
    expect(parseTab("tab://collection/%ZZ")).toEqual({
      kind: "collection",
      path: "tab://collection/%ZZ",
      collectionPath: null,
    });
    expect(parseTab("notes/today.md")).toEqual({ kind: "file", path: "notes/today.md" });
    expect(parseTab(null)).toBeNull();
  });

  it("persists and restores the largest multibyte moment identity", () => {
    const tabPath = momentDiffTabPath("界".repeat(200));
    const state = openTab(defaultWorkbenchState(), tabPath);

    // Exercise the same strict payload parser the main-process persistence
    // handler uses. The moment-id contract permits 200 characters, including
    // characters whose percent encoding takes nine identity characters each.
    const persisted = SetWorkspaceUiStatePayload.parse({
      workspaceId: "workspace",
      state: serializeUiState(state),
    }).state;
    const restored = parseUiState(persisted);

    expect(allTabs(restored).map((tab) => tab.path)).toEqual([tabPath]);
    expect(activeTabPath(restored)).toBe(tabPath);
    expect(tabPath.length).toBeLessThanOrEqual(4096);
  });

  it("recognizes version compare pages as virtual tabs with encoded version ids", () => {
    const path = versionCompareTabPath("version id/with strange chars");
    expect(parseTab(path).kind).toBe("versionCompare");
    expect(TAB_KINDS[parseTab(path).kind].virtual).toBe(true);
    expect(parseTab(path)).toEqual({
      kind: "versionCompare",
      path,
      versionId: "version id/with strange chars",
    });
    expect(parseTab("tab://versions/compare/")).toEqual({
      kind: "versionCompare",
      path: "tab://versions/compare/",
      versionId: null,
    });
    expect(parseTab("tab://versions/compare/%ZZ")).toEqual({
      kind: "versionCompare",
      path: "tab://versions/compare/%ZZ",
      versionId: null,
    });
    expect(parseTab("notes/today.md")).toEqual({ kind: "file", path: "notes/today.md" });
    expect(parseTab(null)).toBeNull();
  });

  it("recognizes site previews as virtual tabs with encoded site roots", () => {
    const path = siteTabPath("clients/acme website");
    expect(parseTab(path).kind).toBe("site");
    expect(TAB_KINDS[parseTab(path).kind].virtual).toBe(true);
    expect(parseTab(path)).toEqual({ kind: "site", path, siteRoot: "clients/acme website" });
    expect(parseTab("tab://app/")).toEqual({ kind: "site", path: "tab://app/", siteRoot: null });
    expect(parseTab(null)).toBeNull();
    expect(parseTab("not-a-site-path")).toEqual({ kind: "file", path: "not-a-site-path" });

    const reservedRoot = "clients/site/nested?view=main#summary";
    expect(parseTab(siteTabPath(reservedRoot))).toEqual({
      kind: "site",
      path: siteTabPath(reservedRoot),
      siteRoot: reservedRoot,
    });
  });

  it("recognizes new pages as virtual tabs with the folder they were made in", () => {
    const path = newPageTabPath("page-1", "Trip/day 2");
    expect(TAB_KINDS[parseTab(path).kind].virtual).toBe(true);
    expect(parseTab(path)).toEqual({ kind: "newPage", path, id: "page-1", folder: "Trip/day 2" });
    expect(parseTab(newPageTabPath("page-2", ""))).toEqual({
      kind: "newPage",
      path: newPageTabPath("page-2", ""),
      id: "page-2",
      folder: "",
    });
    expect(parseTab("tab://new-page/page-3").kind).toBe("removed");
  });

  it("turns a new page's tab into its file's tab where it stands", () => {
    const page = newPageTabPath("page-1", "");
    const state = withTabs("notes/a.md", page, "notes/b.md");
    const opened = replaceTab(
      activateTab(state, DEFAULT_EDITOR_GROUP_ID, page),
      page,
      "Untitled.md",
    );
    expect(allTabs(opened).map((tab) => tab.path)).toEqual([
      "notes/a.md",
      "Untitled.md",
      "notes/b.md",
    ]);
    expect(activeTabPath(opened)).toBe("Untitled.md");

    const shown = replaceTab(withTabs(page, "Untitled.md"), page, "Untitled.md");
    expect(allTabs(shown).map((tab) => tab.path)).toEqual(["Untitled.md"]);
    expect(replaceTab(state, "tab://new-page/gone/", "Untitled.md")).toBe(state);
  });

  it.each([
    ["apps/trip", "trip"],
    ["clients/acme/portal", "portal"],
    ["apps/100% done", "100% done"],
  ])("names the app at %s by its folder", (root, name) => {
    const tab = parseTab(siteTabPath(root)),
      rules = TAB_KINDS.site;
    expect([rules.title(tab), rules.tooltip(tab), rules.explorerTitle(tab)]).toEqual([
      name,
      root,
      name,
    ]);
  });

  it("keeps the tab address for an app folder that cannot be decoded", () => {
    const tab = parseTab("tab://app/%ZZ"),
      rules = TAB_KINDS.site;
    expect([rules.title(tab), rules.tooltip(tab), rules.explorerTitle(tab)]).toEqual([
      "%ZZ",
      "tab://app/%ZZ",
      "%ZZ",
    ]);
  });

  it("refuses a virtual tab at the open-tab cap, which is what the shell reports", () => {
    // openVirtualTab turns exactly this refusal — openTab handing back the
    // same state — into the line naming the limit. A virtual tab that opened
    // some other way would slip past the cap and never be refused out loud.
    const full: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups: Array.from({ length: MAX_OPEN_TABS }, (_, index) => ({
        id: `group-${index}`,
        tabs: [{ path: `file-${index}.md` }],
        activeTab: `file-${index}.md`,
        size: 1 / MAX_OPEN_TABS,
      })),
      activeEditorGroup: "group-0",
    };
    expect(allTabs(full)).toHaveLength(MAX_OPEN_TABS);

    expect(openTab(full, versionCompareTabPath("version-1"))).toBe(full);
  });

  it("activateTab only activates an open tab", () => {
    const state = withTabs("a.md", "b.md");
    expect(activateTab(state, DEFAULT_EDITOR_GROUP_ID, "a.md").editorGroups[0].activeTab).toBe(
      "a.md",
    );
    expect(activateTab(state, DEFAULT_EDITOR_GROUP_ID, "ghost.md")).toBe(state);
  });

  it("closing the active tab activates the neighbor that slid into its slot", () => {
    const state = activateTab(withTabs("a.md", "b.md", "c.md"), DEFAULT_EDITOR_GROUP_ID, "b.md");
    const next = closeTab(state, DEFAULT_EDITOR_GROUP_ID, "b.md");
    expect(next.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["a.md", "c.md"]);
    expect(next.editorGroups[0].activeTab).toBe("c.md");
  });

  it("closing the active tab returns to the tab the group showed before it", () => {
    let state = withTabs("a.md", "b.md", "c.md", "d.md");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "b.md");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "a.md");
    const followed = openTab(state, "e.md");
    expect(activeTabPath(closeTab(followed, DEFAULT_EDITOR_GROUP_ID, "e.md"))).toBe("a.md");
    // A tab closed since is skipped for the one shown before it.
    const skipped = closeTab(followed, DEFAULT_EDITOR_GROUP_ID, "a.md");
    expect(activeTabPath(closeTab(skipped, DEFAULT_EDITOR_GROUP_ID, "e.md"))).toBe("b.md");
    expect(serializeUiState(followed).editorGroups[0]).not.toHaveProperty("previous");
  });

  it("returns to the tab shown before through a rename and a tab moved in", () => {
    let state = activateTab(withTabs("a.md", "b.md", "c.md"), DEFAULT_EDITOR_GROUP_ID, "a.md");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "c.md");
    const renamed = remapWorkbenchPaths(state, (path) => (path === "a.md" ? "a2.md" : path));
    expect(activeTabPath(closeTab(renamed, DEFAULT_EDITOR_GROUP_ID, "c.md"))).toBe("a2.md");

    state = moveTabToNewGroup(
      withTabs("x.md", "y.md", "m.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "m.md",
      "g2",
    );
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "y.md");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "x.md");
    state = moveTabToGroup(state, "g2", DEFAULT_EDITOR_GROUP_ID, "m.md", 0);
    expect(activeTabPath(closeTab(state, DEFAULT_EDITOR_GROUP_ID, "m.md"))).toBe("x.md");
  });

  it("closing the last active tab falls back to the new last tab, then null", () => {
    const last = withTabs("a.md", "b.md"); // active: b.md
    const afterLast = closeTab(last, DEFAULT_EDITOR_GROUP_ID, "b.md");
    expect(activeTabPath(afterLast)).toBe("a.md");
    expect(activeTabPath(closeTab(afterLast, DEFAULT_EDITOR_GROUP_ID, "a.md"))).toBeNull();
  });

  it("closing an inactive tab keeps the active one", () => {
    const state = withTabs("a.md", "b.md", "c.md"); // active: c.md
    const next = closeTab(state, DEFAULT_EDITOR_GROUP_ID, "a.md");
    expect(activeTabPath(next)).toBe("c.md");
    expect(next.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["b.md", "c.md"]);
  });

  it("closing an unknown tab is a no-op (same reference)", () => {
    const state = withTabs("a.md");
    expect(closeTab(state, DEFAULT_EDITOR_GROUP_ID, "ghost.md")).toBe(state);
  });

  it("moveTab reorders forward and backward without touching activation", () => {
    const state = withTabs("a.md", "b.md", "c.md"); // active: c.md
    const forward = moveTab(state, DEFAULT_EDITOR_GROUP_ID, 0, 2);
    expect(forward.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["b.md", "c.md", "a.md"]);
    expect(activeTabPath(forward)).toBe("c.md");
    const back = moveTab(forward, DEFAULT_EDITOR_GROUP_ID, 2, 0);
    expect(back.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("moveTab clamps the target and no-ops invalid or same-slot moves (same reference)", () => {
    const state = withTabs("a.md", "b.md");
    expect(
      moveTab(state, DEFAULT_EDITOR_GROUP_ID, 0, 99).editorGroups[0].tabs.map((tab) => tab.path),
    ).toEqual(["b.md", "a.md"]);
    expect(moveTab(state, DEFAULT_EDITOR_GROUP_ID, 0, -5)).toBe(state); // clamps to 0 === from
    expect(moveTab(state, DEFAULT_EDITOR_GROUP_ID, -1, 1)).toBe(state);
    expect(moveTab(state, DEFAULT_EDITOR_GROUP_ID, 5, 0)).toBe(state);
    expect(moveTab(state, DEFAULT_EDITOR_GROUP_ID, 1, 1)).toBe(state);
    expect(moveTab(state, DEFAULT_EDITOR_GROUP_ID, 0.5, 1)).toBe(state);
  });
});

describe("mergeSavedTabs (Restore tabs)", () => {
  const saved: WorkbenchState = {
    ...defaultWorkbenchState(),
    editorGroups: [
      { id: DEFAULT_EDITOR_GROUP_ID, tabs: [{ path: "b.md" }], activeTab: "b.md", size: 0.5 },
      {
        id: "right",
        tabs: [
          ...Array.from({ length: 98 }, (_, i) => ({ path: `saved-${i}.md` })),
          { path: "b.md" },
        ],
        activeTab: "b.md",
        size: 0.5,
      },
    ],
    activeEditorGroup: "right",
  };
  const paths = (state: WorkbenchState) => allTabs(state).map((tab) => tab.path);

  it("keeps every tab open now when they fill the limit", () => {
    const shown = withTabs(
      ...Array.from({ length: MAX_OPEN_TABS }, (_, i) => newPageTabPath(`typed-${i}`, "")),
    );
    const merged = mergeSavedTabs(saved, shown);
    expect(new Set(paths(merged))).toEqual(new Set(paths(shown)));
    expect(activeTabPath(merged)).toBe(activeTabPath(shown));
  });

  it("closes a second copy of a saved file before a tab open now", () => {
    const shown = withTabs(
      ...Array.from({ length: 98 }, (_, i) => `saved-${i}.md`),
      "b.md",
      newPageTabPath("typed", ""),
    );
    const merged = mergeSavedTabs(saved, shown);
    expect(paths(merged)).toHaveLength(MAX_OPEN_TABS);
    expect(new Set(paths(merged))).toEqual(new Set(paths(shown)));
    expect(merged.editorGroups[1].tabs.map((tab) => tab.path)).toContain("b.md");
  });

  it("closes saved tabs nobody has open before the ones a group shows", () => {
    const shown = withTabs("a.md", "c.md");
    const merged = mergeSavedTabs(saved, shown);
    expect(paths(merged)).toHaveLength(MAX_OPEN_TABS);
    expect(paths(merged)).toEqual(expect.arrayContaining(["a.md", "b.md", "c.md", "saved-97.md"]));
    expect(paths(merged)).not.toContain("saved-0.md");
    expect(paths(merged).filter((path) => path === "b.md")).toHaveLength(2);
  });

  it("keeps an app open now in its group, so it doesn't reload", () => {
    const app = siteTabPath("trip");
    const savedApp: WorkbenchState = {
      ...saved,
      editorGroups: [
        saved.editorGroups[0],
        { ...saved.editorGroups[1], tabs: [{ path: "b.md" }, { path: app }], activeTab: app },
      ],
    };
    const merged = mergeSavedTabs(savedApp, withTabs(app));
    expect(merged.editorGroups.map((group) => group.tabs.map((tab) => tab.path))).toEqual([
      ["b.md", app],
      ["b.md"],
    ]);
    expect(merged.activeEditorGroup).toBe(DEFAULT_EDITOR_GROUP_ID);
  });

  it("keeps what each group shows when an app stays in a group out of focus", () => {
    const app = siteTabPath("trip");
    const savedApp: WorkbenchState = {
      ...saved,
      editorGroups: [
        saved.editorGroups[0],
        { ...saved.editorGroups[1], tabs: [{ path: "b.md" }, { path: app }], activeTab: app },
      ],
    };
    const shown: WorkbenchState = {
      ...defaultWorkbenchState(),
      editorGroups: [
        {
          id: DEFAULT_EDITOR_GROUP_ID,
          tabs: [{ path: app }, { path: "c.md" }],
          activeTab: "c.md",
          size: 0.5,
        },
        { id: "right", tabs: [{ path: "d.md" }], activeTab: "d.md", size: 0.5 },
      ],
      activeEditorGroup: "right",
    };
    const merged = mergeSavedTabs(savedApp, shown);
    expect(
      merged.editorGroups.map((group) => [group.tabs.map((tab) => tab.path), group.activeTab]),
    ).toEqual([
      [["b.md", app], "b.md"],
      [["b.md", "c.md", "d.md"], "d.md"],
    ]);
    expect(merged.activeEditorGroup).toBe("right");
  });
});

describe("views and panels", () => {
  it("setView switches the view and reveals a hidden panel", () => {
    const hidden = toggleSidebar(defaultWorkbenchState());
    const next = setView(hidden, "search");
    expect(next.activeView).toBe("search");
    expect(next.sidebarVisible).toBe(true);
  });

  it("re-selecting the active view toggles the panel (old collapse button)", () => {
    const state = defaultWorkbenchState();
    const collapsed = setView(state, "explorer");
    expect(collapsed.sidebarVisible).toBe(false);
    expect(setView(collapsed, "explorer").sidebarVisible).toBe(true);
  });

  it("toggleSidebar and toggleAbout flip independently", () => {
    const state = toggleSidebar(defaultWorkbenchState());
    expect(state.sidebarVisible).toBe(false);
    expect(state.aboutVisible).toBe(false);
    expect(toggleAbout(state).aboutVisible).toBe(true);
    expect(toggleAbout(state).sidebarVisible).toBe(false);
  });

  it("selects Search like the tree and leaves the About rail alone", () => {
    const state = toggleAbout(defaultWorkbenchState());
    const search = setView(state, "search");
    expect(search.activeView).toBe("search");
    expect(search.sidebarVisible).toBe(true);
    expect(search.aboutVisible).toBe(true);
    expect(setView(search, "search").sidebarVisible).toBe(false);
    expect(setView(setView(search, "search"), "search")).toEqual(search);
  });

  it("showView shows a view and never hides it", () => {
    const search = showView(defaultWorkbenchState(), "search");
    expect(search.activeView).toBe("search");
    expect(search.sidebarVisible).toBe(true);
    expect(showView(search, "search")).toBe(search);
    const hidden = toggleSidebar(search);
    expect(showView(hidden, "search")).toEqual(search);
  });
});

describe("rail widths", () => {
  it("clamps sidebars into generous bounds and rounds; non-finite resets to the default", () => {
    expect(clampSidebarWidth(10)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(9999)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(1200)).toBe(1200);
    expect(clampSidebarWidth(300.6)).toBe(301);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it("clamps the About rail into the same generous resize range", () => {
    expect(clampAboutWidth(10)).toBe(ABOUT_MIN_WIDTH);
    expect(clampAboutWidth(9999)).toBe(ABOUT_MAX_WIDTH);
    expect(clampAboutWidth(1200)).toBe(1200);
    expect(clampAboutWidth(300.6)).toBe(301);
    expect(clampAboutWidth(Number.NaN)).toBe(ABOUT_DEFAULT_WIDTH);
    expect(clampAboutWidth(Number.POSITIVE_INFINITY)).toBe(ABOUT_DEFAULT_WIDTH);
  });

  it("setSidebarWidth stores the clamped width and no-ops on no change", () => {
    const state = defaultWorkbenchState();
    expect(setSidebarWidth(state, 400).sidebarWidth).toBe(400);
    expect(setSidebarWidth(state, SIDEBAR_DEFAULT_WIDTH)).toBe(state);
  });

  it("setAboutWidth stores the clamped width and no-ops on no change", () => {
    const state = defaultWorkbenchState();
    expect(setAboutWidth(state, 360).aboutWidth).toBe(360);
    expect(setAboutWidth(state, ABOUT_DEFAULT_WIDTH)).toBe(state);
  });
});

describe("ui-state persistence round-trip", () => {
  it("restores Apps tabs and drops tabs from genuinely removed surfaces", () => {
    const sitePath = siteTabPath("client-portal");
    const removedPath = "tab://retired-dashboard/client-portal";
    const restored = parseUiState({
      ...serializeUiState(withTabs("notes/a.md")),
      editorGroups: [
        {
          id: DEFAULT_EDITOR_GROUP_ID,
          tabs: ["notes/a.md", sitePath, removedPath],
          activeTab: sitePath,
          size: 1,
        },
      ],
    });

    expect(allTabs(restored).map((tab) => tab.path)).toEqual(["notes/a.md", sitePath]);
    expect(restored.editorGroups[0]!.activeTab).toBe(sitePath);
    expect(parseTab(sitePath).kind).toBe("site");
    expect(parseTab(removedPath).kind).toBe("removed");
    expect(parseTab(GRAPH_TAB_PATH).kind).toBe("graph");
    expect(parseTab("notes/tab://app/a.md").kind).toBe("file");
    expect(parseTab("notes/a.md").kind).toBe("file");
  });

  it("does not restore a new page, which has no file yet", () => {
    const page = newPageTabPath("page-1", "");
    const restored = parseUiState(serializeUiState(withTabs("notes/a.md", page)));
    expect(allTabs(restored).map((tab) => tab.path)).toEqual(["notes/a.md"]);
  });

  it("opens the Explorer for a layout saved on the Apps view, which the rail no longer has", () => {
    expect(
      parseUiState({
        ...serializeUiState(defaultWorkbenchState()),
        activeView: "sites",
      }).activeView,
    ).toBe("explorer");
  });

  it("serialize → parse restores the workbench state", () => {
    let state = withTabs("notes/a.md", "notes/b.md");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "notes/b.md", "right");
    state = openTab(state, "notes/a.md", "right");
    state = resizeEditorGroups(state, DEFAULT_EDITOR_GROUP_ID, "right", 0.35);
    state = setView(state, "search");
    state = setSidebarWidth(state, 333);
    state = setAboutWidth(state, 444);
    state = toggleAbout(state);
    expect(parseUiState(serializeUiState(state))).toEqual(unsaved(state));
  });

  it("keeps Search open across a restart, through the stored file's schema", () => {
    const stored = serializeUiState(setView(defaultWorkbenchState(), "search"));
    expect(
      SetWorkspaceUiStatePayload.parse({ workspaceId: "workspace", state: stored }).state
        .activeView,
    ).toBe("search");
    expect(parseUiState(stored).activeView).toBe("search");
  });

  it("falls back to the explorer for a stored view this build does not know", () => {
    expect(
      parseUiState({ ...serializeUiState(defaultWorkbenchState()), activeView: "plugins" })
        .activeView,
    ).toBe("explorer");
  });

  it.each(["chats", "history", "sharing"] as const)(
    "restores the %s sidebar view",
    (activeView) => {
      expect(
        parseUiState({ ...serializeUiState(defaultWorkbenchState()), activeView }).activeView,
      ).toBe(activeView);
    },
  );

  it.each(["graph", "app-view:apps%2Ftrip"])(
    "opens the tree for the retired %s sidebar view",
    (activeView) => {
      expect(
        parseUiState({ ...serializeUiState(defaultWorkbenchState()), activeView }).activeView,
      ).toBe("explorer");
    },
  );

  it("does not migrate or alias the version-1 flat-tab contract", () => {
    expect(parseUiState({ version: 1, tabs: ["a.md"], activeTab: "a.md" })).toEqual(
      defaultWorkbenchState(),
    );
  });

  it("ignores the retired Explorer mode and Open editors height in an older file", () => {
    const raw = {
      version: 3,
      editorGroups: [{ id: "primary", tabs: ["a.md"], activeTab: "a.md", size: 1 }],
      activeEditorGroup: "primary",
    };
    const legacy = parseUiState({ ...raw, explorerMode: "files", openEditorsHeight: 210 });
    expect(legacy).toEqual(parseUiState(raw));
    expect(legacy).not.toHaveProperty("explorerMode");
    expect(legacy).not.toHaveProperty("openEditorsHeight");
    expect(serializeUiState(legacy)).not.toHaveProperty("explorerMode");
    expect(serializeUiState(legacy)).not.toHaveProperty("openEditorsHeight");
  });

  it("parse is tolerant: null/garbage/foreign shapes yield defaults", () => {
    expect(parseUiState(null)).toEqual(defaultWorkbenchState());
    expect(parseUiState("nonsense")).toEqual(defaultWorkbenchState());
    expect(parseUiState({ activeView: "evil", sidebarWidth: "wide" })).toEqual(
      defaultWorkbenchState(),
    );
  });

  it("repairs groups field by field and normalizes positive sizes", () => {
    const state = parseUiState({
      version: 3,
      sidebarWidth: 5,
      aboutWidth: 9999,
      editorGroups: [
        {
          id: "left",
          tabs: ["a.md", "a.md", 42, "", "b.md"],
          activeTab: "missing.md",
          size: 3,
        },
        {
          id: "right",
          tabs: ["b.md", "c.md"],
          activeTab: "c.md",
          size: -1,
        },
        { id: "left", tabs: ["ignored.md"], activeTab: "ignored.md", size: 1 },
      ],
      activeEditorGroup: "missing",
    });
    expect(state.sidebarWidth).toBe(SIDEBAR_MIN_WIDTH);
    expect(state.aboutWidth).toBe(ABOUT_MAX_WIDTH);
    expect(state.editorGroups.map((group) => group.id)).toEqual(["left", "right"]);
    expect(state.editorGroups[0].tabs.map((tab) => tab.path)).toEqual(["a.md", "b.md"]);
    expect(state.editorGroups[0].activeTab).toBe("a.md");
    expect(state.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["b.md", "c.md"]);
    expect(state.editorGroups[1].activeTab).toBe("c.md");
    expect(state.editorGroups.map((group) => group.size)).toEqual([0.75, 0.25]);
    expect(state.activeEditorGroup).toBe("left");
  });

  it("keeps the first restored Chats owner and repairs duplicate Chats focus", () => {
    const state = parseUiState({
      version: 3,
      editorGroups: [
        {
          id: "left",
          tabs: [CHATS_TAB_PATH, "shared.md"],
          activeTab: "shared.md",
          size: 0.5,
        },
        {
          id: "right",
          tabs: ["shared.md", CHATS_TAB_PATH, "right.md"],
          activeTab: CHATS_TAB_PATH,
          size: 0.5,
        },
      ],
      activeEditorGroup: "right",
    });

    expect(state.editorGroups[0].tabs.map((tab) => tab.path)).toEqual([
      CHATS_TAB_PATH,
      "shared.md",
    ]);
    expect(state.editorGroups[0].activeTab).toBe(CHATS_TAB_PATH);
    expect(state.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["shared.md", "right.md"]);
    expect(state.editorGroups[1].activeTab).toBe("shared.md");
    expect(state.activeEditorGroup).toBe("left");
    expect(allTabs(state).filter((tab) => tab.path === CHATS_TAB_PATH)).toHaveLength(1);
  });

  it.each([["site preview", siteTabPath("client-portal"), "tab://app/%63lient-portal"]])(
    "keeps the first restored %s owner",
    (_label, path, alias) => {
      const state = parseUiState({
        version: 3,
        editorGroups: [
          {
            id: "left",
            tabs: [path, "left.md"],
            activeTab: "left.md",
            size: 0.5,
          },
          {
            id: "right",
            tabs: [alias, "right.md"],
            activeTab: alias,
            size: 0.5,
          },
        ],
        activeEditorGroup: "right",
      });

      expect(allTabs(state).filter((tab) => tab.path === path)).toHaveLength(1);
      expect(state.activeEditorGroup).toBe("left");
      expect(state.editorGroups[0].activeTab).toBe(path);
      expect(state.editorGroups[1].activeTab).toBe("right.md");
    },
  );

  it("does not charge discarded duplicate Chats entries against the tab cap", () => {
    const realFiles = Array.from({ length: MAX_OPEN_TABS - 1 }, (_, index) => `file-${index}.md`);
    const state = parseUiState({
      version: 3,
      editorGroups: [
        {
          id: "left",
          tabs: [CHATS_TAB_PATH],
          activeTab: CHATS_TAB_PATH,
          size: 0.5,
        },
        {
          id: "right",
          tabs: [CHATS_TAB_PATH, ...realFiles],
          activeTab: realFiles[0],
          size: 0.5,
        },
      ],
      activeEditorGroup: "right",
    });

    expect(allTabs(state)).toHaveLength(MAX_OPEN_TABS);
    expect(state.editorGroups[1].tabs.at(-1)?.path).toBe(realFiles.at(-1));
  });

  it("parse reads only own fields — inherited (prototype) fields never become state", () => {
    const inherited = parseUiState(
      Object.create({
        version: 3,
        activeView: "history",
        sidebarVisible: false,
        sidebarWidth: 480,
        editorGroups: [{ id: "evil", tabs: ["evil.md"], activeTab: "evil.md", size: 1 }],
        activeEditorGroup: "evil",
        aboutVisible: true,
      }),
    );
    expect(inherited).toEqual(defaultWorkbenchState());
  });

  it("parse stops collecting tabs at the total cap across adversarial groups", () => {
    // 100k entries, junk interleaved: the collector must stop once it has
    // MAX_OPEN_TABS valid group-local paths (never filter/dedupe the whole array)
    // and keep the first valid entries in order.
    const huge: unknown[] = [];
    for (let i = 0; i < 100_000; i++) {
      huge.push(42, "", `f${i}.md`, `f${i}.md`);
    }
    const state = parseUiState({
      version: 3,
      editorGroups: [
        { id: "left", tabs: huge, activeTab: "f0.md", size: 1 },
        { id: "right", tabs: ["too-late.md"], activeTab: "too-late.md", size: 1 },
      ],
      activeEditorGroup: "left",
    });
    expect(allTabs(state)).toHaveLength(MAX_OPEN_TABS);
    expect(allTabs(state)[0].path).toBe("f0.md");
    expect(allTabs(state)[MAX_OPEN_TABS - 1].path).toBe(`f${MAX_OPEN_TABS - 1}.md`);
    expect(activeTabPath(state)).toBe("f0.md");
  });

  it("parse caps editor groups and repairs focus beyond the retained prefix", () => {
    const rawGroups = Array.from({ length: MAX_EDITOR_GROUPS + 1 }, (_, index) => ({
      id: `group-${index}`,
      tabs: [],
      activeTab: null,
      size: 1,
    }));
    const state = parseUiState({
      version: 3,
      editorGroups: rawGroups,
      activeEditorGroup: rawGroups[MAX_EDITOR_GROUPS].id,
    });

    expect(state.editorGroups).toHaveLength(MAX_EDITOR_GROUPS);
    expect(state.editorGroups.at(-1)?.id).toBe(`group-${MAX_EDITOR_GROUPS - 1}`);
    expect(state.activeEditorGroup).toBe("group-0");
  });

  it("parse never reads editor-group entries after the raw-entry cap", () => {
    const rawGroups = Array<unknown>(MAX_EDITOR_GROUPS + 1).fill(null);
    Object.defineProperty(rawGroups, MAX_EDITOR_GROUPS, {
      get: () => {
        throw new Error("read past editor-group cap");
      },
    });

    expect(
      parseUiState({
        version: 3,
        editorGroups: rawGroups,
        activeEditorGroup: "missing",
      }),
    ).toEqual(defaultWorkbenchState());
  });
});

describe("explorer expansion + pins", () => {
  it("toggleFolderExpanded flips membership; setFolderExpanded no-ops on no change", () => {
    let state = defaultWorkbenchState();
    state = toggleFolderExpanded(state, "notes");
    expect(state.expandedFolders).toEqual(["notes"]);
    expect(setFolderExpanded(state, "notes", true)).toBe(state);
    state = toggleFolderExpanded(state, "notes");
    expect(state.expandedFolders).toEqual([]);
    expect(setFolderExpanded(state, "notes", false)).toBe(state);
  });

  it("togglePinned flips membership and caps at the bound (oldest gives way)", () => {
    let state = defaultWorkbenchState();
    state = togglePinned(state, "a.md");
    state = togglePinned(state, "b.md");
    expect(state.pinned).toEqual(["a.md", "b.md"]);
    state = togglePinned(state, "a.md");
    expect(state.pinned).toEqual(["b.md"]);
    for (let i = 0; i < MAX_PINNED_PATHS + 5; i++) {
      state = togglePinned(state, `pin-${i}.md`);
    }
    expect(state.pinned).toHaveLength(MAX_PINNED_PATHS);
    expect(state.pinned[MAX_PINNED_PATHS - 1]).toBe(`pin-${MAX_PINNED_PATHS + 4}.md`);
  });

  it("expansion caps at its bound the same way", () => {
    let state = defaultWorkbenchState();
    for (let i = 0; i < MAX_EXPANDED_FOLDERS + 3; i++) {
      state = setFolderExpanded(state, `dir-${i}`, true);
    }
    expect(state.expandedFolders).toHaveLength(MAX_EXPANDED_FOLDERS);
  });

  it("serialize → parse round-trips expansion and pins; old files parse to empty", () => {
    let state = withTabs("a.md");
    state = setFolderExpanded(state, "notes", true);
    state = togglePinned(state, "a.md");
    const restored = parseUiState(serializeUiState(state));
    expect(restored.expandedFolders).toEqual(["notes"]);
    expect(restored.pinned).toEqual(["a.md"]);
    const old = parseUiState({ version: 1, tabs: ["a.md"], activeTab: "a.md" });
    expect(old.expandedFolders).toEqual([]);
    expect(old.pinned).toEqual([]);
  });
});

describe("recent files", () => {
  it("records most-recent-first with dedupe; re-opening the head no-ops", () => {
    let state = defaultWorkbenchState();
    state = recordRecentFile(state, "a.md");
    state = recordRecentFile(state, "b.md");
    expect(state.recentFiles).toEqual(["b.md", "a.md"]);
    state = recordRecentFile(state, "a.md");
    expect(state.recentFiles).toEqual(["a.md", "b.md"]);
    expect(recordRecentFile(state, "a.md")).toBe(state); // head re-open: same ref
  });

  it("caps at MAX_RECENT_FILES (oldest gives way)", () => {
    let state = defaultWorkbenchState();
    for (let i = 0; i < MAX_RECENT_FILES + 5; i++) {
      state = recordRecentFile(state, `f-${i}.md`);
    }
    expect(state.recentFiles).toHaveLength(MAX_RECENT_FILES);
    expect(state.recentFiles[0]).toBe(`f-${MAX_RECENT_FILES + 4}.md`);
  });

  it("round-trips through ui-state; old files parse to empty", () => {
    let state = withTabs("a.md");
    state = recordRecentFile(state, "a.md");
    expect(parseUiState(serializeUiState(state)).recentFiles).toEqual(["a.md"]);
    expect(parseUiState({ version: 1, tabs: ["a.md"], activeTab: "a.md" }).recentFiles).toEqual([]);
  });
});

describe("direct tab names", () => {
  const ann = "https://server#https://relay#ann";
  const alice = chatTabPath({ kind: "dm", id: "c-alice" });
  const sam = chatTabPath({ kind: "dm", id: "c-sam" });

  it("keeps a name only while its tab is open, and saves it with the tabs", () => {
    let state = withTabs(alice, sam);
    state = setDirectTabName(state, "c-alice", ann, "Alice Moreno");
    state = setDirectTabName(state, "c-sam", ann, "Sam Rivera");
    expect(setDirectTabName(state, "c-alice", ann, "Alice Moreno")).toBe(state);
    // A conversation with no open tab keeps no name.
    expect(setDirectTabName(state, "c-lee", ann, "Lee Park")).toBe(state);
    expect(parseUiState(serializeUiState(state)).directNames).toEqual({
      "c-alice": { account: ann, name: "Alice Moreno" },
      "c-sam": { account: ann, name: "Sam Rivera" },
    });
    state = closeTab(state, DEFAULT_EDITOR_GROUP_ID, alice);
    expect(state.directNames).toEqual({ "c-sam": { account: ann, name: "Sam Rivera" } });
    expect(parseUiState(serializeUiState(state)).directNames).toEqual({
      "c-sam": { account: ann, name: "Sam Rivera" },
    });
  });

  it("parse drops foreign entries, names without a tab, and entries past the cap", () => {
    const serialized = serializeUiState(withTabs(alice));
    expect(
      parseUiState({
        ...serialized,
        directNames: {
          "c-alice": { account: ann, name: "Alice Moreno" },
          "c-lee": { account: ann, name: "Lee Park" },
        },
      }).directNames,
    ).toEqual({ "c-alice": { account: ann, name: "Alice Moreno" } });
    for (const entry of [
      { account: ann },
      { account: "", name: "A" },
      { account: ann, name: "x".repeat(201) },
      "Alice",
    ]) {
      expect(
        parseUiState({ ...serialized, directNames: { "c-alice": entry } }).directNames,
      ).toEqual({});
    }
    expect(
      parseUiState({ ...serialized, directNames: { "c alice": { account: ann, name: "A" } } })
        .directNames,
    ).toEqual({});
    const paths: string[] = [];
    const flood: Record<string, unknown> = {};
    for (let i = 0; i < MAX_DIRECT_NAMES + 20; i++) {
      flood[`c-${i}`] = { account: ann, name: `Person ${i}` };
      paths.push(chatTabPath({ kind: "dm", id: `c-${i}` }));
    }
    const restored = parseUiState({ ...serializeUiState(withTabs(...paths)), directNames: flood });
    expect(Object.keys(restored.directNames).length).toBeLessThanOrEqual(MAX_DIRECT_NAMES);
  });

  it("keeps an open tab's name behind a file's worth of names for closed tabs", () => {
    const names: Record<string, unknown> = {};
    for (let i = 0; i < MAX_DIRECT_NAMES; i++)
      names[`c-closed-${i}`] = { account: ann, name: `Person ${i}` };
    names["c-alice"] = { account: ann, name: "Alice Moreno" };
    expect(
      parseUiState({ ...serializeUiState(withTabs(alice)), directNames: names }).directNames,
    ).toEqual({ "c-alice": { account: ann, name: "Alice Moreno" } });
  });
});

describe("collection views", () => {
  it("stores, overwrites, and clears the view per collection path", () => {
    let state = defaultWorkbenchState();
    state = setCollectionActiveView(state, "tasks", "Board");
    state = setCollectionActiveView(state, "people", "Table");
    expect(state.collectionViews).toEqual({ tasks: "Board", people: "Table" });
    expect(setCollectionActiveView(state, "tasks", "Board")).toBe(state);
    state = setCollectionActiveView(state, "tasks", "Calendar");
    expect(state.collectionViews.tasks).toBe("Calendar");
    state = setCollectionActiveView(state, "tasks", null);
    expect(state.collectionViews).toEqual({ people: "Table" });
    expect(setCollectionActiveView(state, "tasks", null)).toBe(state);
  });

  it("caps at MAX_COLLECTION_VIEWS (oldest gives way)", () => {
    let state = defaultWorkbenchState();
    for (let i = 0; i < MAX_COLLECTION_VIEWS + 3; i++) {
      state = setCollectionActiveView(state, `c-${i}`, "Board");
    }
    const paths = Object.keys(state.collectionViews);
    expect(paths).toHaveLength(MAX_COLLECTION_VIEWS);
    expect(paths).not.toContain("c-0");
    expect(paths).toContain(`c-${MAX_COLLECTION_VIEWS + 2}`);
  });

  it("round-trips through ui-state; files written before it parse to empty", () => {
    let state = withTabs("a.md");
    state = setCollectionActiveView(state, "tasks", "Board");
    expect(parseUiState(serializeUiState(state)).collectionViews).toEqual({
      tasks: "Board",
    });
    const { collectionViews: _dropped, ...withoutField } = serializeUiState(state);
    expect(parseUiState(withoutField).collectionViews).toEqual({});
  });

  it("parse drops foreign entries and stops collecting at the cap", () => {
    const serialized = serializeUiState(defaultWorkbenchState());
    expect(parseUiState({ ...serialized, collectionViews: ["Board"] }).collectionViews).toEqual({});
    expect(
      parseUiState({
        ...serialized,
        collectionViews: {
          tasks: 3,
          "": "Board",
          ok: "Board",
          huge: "x".repeat(5000),
        },
      }).collectionViews,
    ).toEqual({ ok: "Board" });
    const flood: Record<string, string> = {};
    for (let i = 0; i < MAX_COLLECTION_VIEWS + 50; i++) flood[`c-${i}`] = "Board";
    expect(
      Object.keys(parseUiState({ ...serialized, collectionViews: flood }).collectionViews),
    ).toHaveLength(MAX_COLLECTION_VIEWS);
  });

  it("parse keeps a collection folder named __proto__", () => {
    const serialized = serializeUiState(defaultWorkbenchState());
    const views = JSON.parse('{"__proto__":"Board","tasks":"Table"}') as Record<string, string>;
    const parsed = parseUiState({ ...serialized, collectionViews: views }).collectionViews;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toBe("Board");
    expect(parsed.tasks).toBe("Table");
  });

  it("follows a collection rename through the remap projection and drops deletions", () => {
    let state = defaultWorkbenchState();
    state = setCollectionActiveView(state, "tasks", "Board");
    state = setCollectionActiveView(state, "junk", "Table");
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "tasks" ? "org/tasks" : path === "junk" ? null : path,
    );
    expect(remapped.collectionViews).toEqual({ "org/tasks": "Board" });
  });
});

describe("remapWorkbenchPaths (rename/move/delete projection)", () => {
  it("remaps every editor group and repairs each active tab", () => {
    let state = moveTabToNewGroup(
      withTabs("left.md", "right.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "right.md",
      "right",
    );
    state = openTab(state, "right-second.md", "right");
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "left.md" ? "left-renamed.md" : path === "right-second.md" ? null : path,
    );
    expect(remapped.editorGroups[0].tabs[0].path).toBe("left-renamed.md");
    expect(remapped.editorGroups[0].activeTab).toBe("left-renamed.md");
    expect(remapped.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["right.md"]);
    expect(remapped.editorGroups[1].activeTab).toBe("right.md");
  });

  it("remaps tabs, the active tab, pins, and expansion through one projection", () => {
    let state = withTabs("team/anna.md", "readme.md");
    state = setFolderExpanded(state, "team", true);
    state = togglePinned(state, "team/anna.md");
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "team" ? "org/team" : path.startsWith("team/") ? `org/${path}` : path,
    );
    expect(allTabs(remapped).map((tab) => tab.path)).toEqual(["org/team/anna.md", "readme.md"]);
    expect(activeTabPath(remapped)).toBe("readme.md");
    expect(remapped.expandedFolders).toEqual(["org/team"]);
    expect(remapped.pinned).toEqual(["org/team/anna.md"]);
  });

  it("a deleted active tab falls back to the last surviving tab; deletions drop pins", () => {
    let state = withTabs("a.md", "junk.md");
    state = togglePinned(state, "junk.md");
    const remapped = remapWorkbenchPaths(state, (path) => (path === "junk.md" ? null : path));
    expect(allTabs(remapped).map((tab) => tab.path)).toEqual(["a.md"]);
    expect(activeTabPath(remapped)).toBe("a.md");
    expect(remapped.pinned).toEqual([]);
  });

  it("a move that collides two tabs onto one path dedupes them", () => {
    const state = withTabs("a.md", "b.md");
    const remapped = remapWorkbenchPaths(state, () => "same.md");
    expect(allTabs(remapped).map((tab) => tab.path)).toEqual(["same.md"]);
    expect(activeTabPath(remapped)).toBe("same.md");
  });

  it("keeps the same remapped path open once in each group", () => {
    const state = createEditorGroupRight(withTabs("a.md"), DEFAULT_EDITOR_GROUP_ID, "right");
    const remapped = remapWorkbenchPaths(state, () => "renamed.md");
    expect(remapped.editorGroups.map((group) => group.tabs.map((tab) => tab.path))).toEqual([
      ["renamed.md"],
      ["renamed.md"],
    ]);
    expect(remapped.editorGroups.map((group) => group.activeTab)).toEqual([
      "renamed.md",
      "renamed.md",
    ]);
  });

  it("a collection tab follows its folder's rename, view preference included", () => {
    let state = withTabs(collectionTabPath("tasks"), "readme.md");
    state = setCollectionActiveView(state, "tasks", "Board");
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "tasks"
        ? "org tasks"
        : path.startsWith("tasks/")
          ? `org tasks/${path.slice("tasks/".length)}`
          : path,
    );
    expect(allTabs(remapped).map((tab) => tab.path)).toEqual([
      collectionTabPath("org tasks"),
      "readme.md",
    ]);
    expect(remapped.collectionViews).toEqual({ "org tasks": "Board" });
  });

  it("a collection tab follows an ancestor folder's move in every split group", () => {
    let state = createEditorGroupRight(
      withTabs(collectionTabPath("team/tasks")),
      DEFAULT_EDITOR_GROUP_ID,
      "right",
    );
    state = setCollectionActiveView(state, "team/tasks", "Calendar");
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "team" ? "org/team" : path.startsWith("team/") ? `org/${path}` : path,
    );
    expect(remapped.editorGroups.map((group) => group.tabs.map((tab) => tab.path))).toEqual([
      [collectionTabPath("org/team/tasks")],
      [collectionTabPath("org/team/tasks")],
    ]);
    expect(remapped.editorGroups.map((group) => group.activeTab)).toEqual([
      collectionTabPath("org/team/tasks"),
      collectionTabPath("org/team/tasks"),
    ]);
    expect(remapped.collectionViews).toEqual({ "org/team/tasks": "Calendar" });
  });

  it("a deleted collection folder closes its tab and the neighbor takes over", () => {
    const state = withTabs("readme.md", collectionTabPath("tasks"));
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "tasks" || path.startsWith("tasks/") ? null : path,
    );
    expect(allTabs(remapped).map((tab) => tab.path)).toEqual(["readme.md"]);
    expect(activeTabPath(remapped)).toBe("readme.md");
  });

  it("a move that collides two collection tabs onto one folder dedupes them", () => {
    const state = withTabs(collectionTabPath("tasks"), collectionTabPath("org/tasks"));
    const remapped = remapWorkbenchPaths(state, (path) =>
      path === "tasks" ? "org/tasks" : path.startsWith("tasks/") ? `org/${path}` : path,
    );
    expect(allTabs(remapped).map((tab) => tab.path)).toEqual([collectionTabPath("org/tasks")]);
  });

  it("a data collection tab and pin follow their folder rename and drop on delete", () => {
    const tableId = "0194e1a1-0000-7000-8000-000000000001";
    const before = transactionalCollectionTabPath("expenses/dataset.json", tableId);
    const after = transactionalCollectionTabPath("spending/dataset.json", tableId);
    let state = withTabs(before, "readme.md");
    state = togglePinned(state, before);
    state = recordRecentFile(state, before);
    const renamed = remapWorkbenchPaths(state, (path) =>
      path === "expenses"
        ? "spending"
        : path.startsWith("expenses/")
          ? `spending/${path.slice("expenses/".length)}`
          : path,
    );
    expect(allTabs(renamed).map((tab) => tab.path)).toEqual([after, "readme.md"]);
    expect(renamed.pinned).toEqual([after]);
    expect(renamed.recentFiles).toEqual([after]);
    const deleted = remapWorkbenchPaths(renamed, (path) =>
      path === "spending" || path.startsWith("spending/") ? null : path,
    );
    expect(allTabs(deleted).map((tab) => tab.path)).toEqual(["readme.md"]);
    expect(deleted.pinned).toEqual([]);
    expect(deleted.recentFiles).toEqual([]);
  });
});

describe("pruneMissingRestoredTabs (restored tabs whose file is gone)", () => {
  const restored = (...paths: string[]): ReadonlySet<string> => new Set(paths);

  it("drops the tab for a path the workspace no longer has", () => {
    const state = withTabs("a.md", "assets/alpha-renamed.png");
    const pruned = pruneMissingRestoredTabs(
      state,
      restored("a.md", "assets/alpha-renamed.png"),
      (path) => path === "a.md",
    );
    expect(allTabs(pruned).map((tab) => tab.path)).toEqual(["a.md"]);
    expect(activeTabPath(pruned)).toBe("a.md");
  });

  it("prunes every editor group and repairs each group activation", () => {
    let state = moveTabToNewGroup(
      withTabs("left.md", "right.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "right.md",
      "right",
    );
    state = openTab(state, "right-survivor.md", "right");
    const pruned = pruneMissingRestoredTabs(
      state,
      restored("left.md", "right.md", "right-survivor.md"),
      (path) => path === "right-survivor.md",
    );
    expect(pruned.editorGroups[0].tabs).toEqual([]);
    expect(pruned.editorGroups[0].activeTab).toBeNull();
    expect(pruned.editorGroups[1].tabs.map((tab) => tab.path)).toEqual(["right-survivor.md"]);
    expect(pruned.editorGroups[1].activeTab).toBe("right-survivor.md");
  });

  it("keeps every tab whose file is still listed (same reference)", () => {
    const state = withTabs("a.md", "b.md");
    expect(pruneMissingRestoredTabs(state, restored("a.md", "b.md"), () => true)).toBe(state);
  });

  it("never touches a tab opened this session, whatever the listing says", () => {
    const state = withTabs("restored.md", "opened-now.md");
    const pruned = pruneMissingRestoredTabs(state, restored("restored.md"), () => false);
    expect(allTabs(pruned).map((tab) => tab.path)).toEqual(["opened-now.md"]);
    expect(activeTabPath(pruned)).toBe("opened-now.md");
  });

  it("prunes nothing when no tab was restored", () => {
    const state = withTabs("a.md", "b.md");
    expect(pruneMissingRestoredTabs(state, restored(), () => false)).toBe(state);
  });

  it("keeps virtual tabs, which have no file to look up", () => {
    const state = withTabs(CHATS_TAB_PATH, HISTORY_TAB_PATH, "a.md");
    const pruned = pruneMissingRestoredTabs(
      state,
      restored(CHATS_TAB_PATH, HISTORY_TAB_PATH, "a.md"),
      () => false,
    );
    expect(allTabs(pruned).map((tab) => tab.path)).toEqual([CHATS_TAB_PATH, HISTORY_TAB_PATH]);
    expect(activeTabPath(pruned)).toBe(HISTORY_TAB_PATH);
  });

  it("leaves pins, expansion, and recents alone — those name folders too", () => {
    let state = withTabs("a.md");
    state = setFolderExpanded(state, "assets", true);
    state = togglePinned(state, "assets");
    state = recordRecentFile(state, "a.md");
    const pruned = pruneMissingRestoredTabs(state, restored("a.md"), (path) => path === "a.md");
    expect(pruned.expandedFolders).toEqual(["assets"]);
    expect(pruned.pinned).toEqual(["assets"]);
    expect(pruned.recentFiles).toEqual(["a.md"]);
  });

  it("a pruned active tab hands over to the last survivor; an empty result nulls it", () => {
    const state = withTabs("a.md", "b.md", "gone.md");
    const all = restored("a.md", "b.md", "gone.md");
    expect(activeTabPath(pruneMissingRestoredTabs(state, all, (path) => path !== "gone.md"))).toBe(
      "b.md",
    );
    const empty = pruneMissingRestoredTabs(state, all, () => false);
    expect(allTabs(empty)).toEqual([]);
    expect(activeTabPath(empty)).toBeNull();
  });
});

it("uses the dataset.json address for Collection tabs and rejects old ID-only addresses", () => {
  const tableId = "00000000-0000-4000-8000-000000000002";
  const datasetPath = "旅行/Equipment list/dataset.json";
  expect(parseTab(transactionalCollectionTabPath(datasetPath, tableId))).toMatchObject({
    kind: "transactionalCollection",
    datasetPath,
    tableId,
  });
  expect(
    parseTab(transactionalCollectionTabPath("00000000-0000-4000-8000-000000000001", tableId)).kind,
  ).toBe("removed");
  expect(parseTab(transactionalCollectionTabPath("../dataset.json", tableId)).kind).toBe("removed");
});

describe("the record a Collection tab shows open, and the record panel's width", () => {
  const data = transactionalCollectionTabPath(
    "data/dataset.json",
    "123e4567-e89b-42d3-a456-426614174002",
  );
  const tasks = collectionTabPath("tasks");

  it("stores, replaces, and clears the open record per tab", () => {
    let state = withTabs(data, tasks);
    state = setCollectionOpenRecord(state, data, "7");
    state = setCollectionOpenRecord(state, tasks, "tasks/a.md");
    expect(state.openRecords).toEqual({ [data]: "7", [tasks]: "tasks/a.md" });
    expect(setCollectionOpenRecord(state, data, "7")).toBe(state);
    state = setCollectionOpenRecord(state, data, '"key"');
    expect(state.openRecords[data]).toBe('"key"');
    state = setCollectionOpenRecord(state, data, null);
    expect(state.openRecords).toEqual({ [tasks]: "tasks/a.md" });
    expect(setCollectionOpenRecord(state, data, null)).toBe(state);
  });

  it("drops a tab's open record once no group shows the tab", () => {
    let state = setCollectionOpenRecord(withTabs("a.md", data), data, "7");
    state = moveTabToNewGroup(state, DEFAULT_EDITOR_GROUP_ID, "a.md", "right");
    state = openTab(state, data, "right");
    state = closeTab(state, DEFAULT_EDITOR_GROUP_ID, data);
    expect(state.openRecords).toEqual({ [data]: "7" });
    state = closeTab(state, "right", data);
    expect(state.openRecords).toEqual({});

    let grouped = setCollectionOpenRecord(withTabs("a.md", data), data, "7");
    grouped = moveTabToNewGroup(grouped, DEFAULT_EDITOR_GROUP_ID, data, "right");
    expect(closeEditorGroup(grouped, "right").openRecords).toEqual({});
  });

  it("drops the open record of a tab another tab replaces", () => {
    let state = setCollectionOpenRecord(withTabs(data, "a.md"), data, "7");
    state = replaceTab(state, data, "b.md");
    expect(state.editorGroups[0]!.tabs.map((tab) => tab.path)).toEqual(["b.md", "a.md"]);
    expect(state.openRecords).toEqual({});
  });

  it("stores no record whose key is longer than a saved layout takes, so the layout still saves", () => {
    // A Data record's key is its id as JSON. An id of 1024 control characters is 6146 characters there.
    const long = JSON.stringify("\u0001".repeat(1024));
    expect(long.length).toBeGreaterThan(MAX_OPEN_RECORD_CHARS);
    let state = setCollectionOpenRecord(withTabs(data, "a.md"), data, "7");
    // The tab shows that record now, so the one saved before it does not come back in its place.
    state = setCollectionOpenRecord(state, data, long);
    expect(state.openRecords).toEqual({});
    expect(setCollectionOpenRecord(state, data, long)).toBe(state);
    expect(
      SetWorkspaceUiStatePayload.safeParse({
        workspaceId: "workspace-a",
        state: serializeUiState(state),
      }).success,
    ).toBe(true);
    const longest = "x".repeat(MAX_OPEN_RECORD_CHARS);
    state = setCollectionOpenRecord(state, data, longest);
    expect(state.openRecords).toEqual({ [data]: longest });
    expect(
      SetWorkspaceUiStatePayload.safeParse({
        workspaceId: "workspace-a",
        state: serializeUiState(state),
      }).success,
    ).toBe(true);
  });

  it("follows a Collection's tab through a rename and goes with a deleted one", () => {
    let state = setCollectionOpenRecord(withTabs(tasks, "a.md"), tasks, "tasks/a.md");
    state = remapWorkbenchPaths(state, (path) => (path === "tasks" ? "org/tasks" : path));
    expect(state.openRecords).toEqual({ [collectionTabPath("org/tasks")]: "tasks/a.md" });
    expect(
      remapWorkbenchPaths(state, (path) => (path === "org/tasks" ? null : path)).openRecords,
    ).toEqual({});
  });

  it("clamps and stores the panel's width", () => {
    const state = defaultWorkbenchState();
    expect(state.recordPanelWidth).toBe(RECORD_PANEL_DEFAULT_WIDTH);
    expect(setRecordPanelWidth(state, RECORD_PANEL_DEFAULT_WIDTH)).toBe(state);
    expect(setRecordPanelWidth(state, 500.4).recordPanelWidth).toBe(500);
    expect(setRecordPanelWidth(state, 10).recordPanelWidth).toBe(RECORD_PANEL_MIN_WIDTH);
    expect(setRecordPanelWidth(state, 99_999).recordPanelWidth).toBe(RECORD_PANEL_MAX_WIDTH);
    expect(setRecordPanelWidth(state, Number.NaN)).toBe(state);
  });

  it("survives a restart through the saved layout, for tabs that restore", () => {
    let state = setCollectionOpenRecord(withTabs(data, "a.md"), data, "7");
    state = setRecordPanelWidth(state, 512);
    const saved = serializeUiState(state);
    expect(
      SetWorkspaceUiStatePayload.safeParse({ workspaceId: "workspace-a", state: saved }).success,
    ).toBe(true);
    const restored = parseUiState(JSON.parse(JSON.stringify(saved)));
    expect(restored.openRecords).toEqual({ [data]: "7" });
    expect(restored.recordPanelWidth).toBe(512);
    const { openRecords: _records, recordPanelWidth: _width, ...before } = saved;
    expect(parseUiState(before).openRecords).toEqual({});
    expect(parseUiState(before).recordPanelWidth).toBe(RECORD_PANEL_DEFAULT_WIDTH);
  });

  it("restores no record for a tab that is not open, a foreign value, or a foreign width", () => {
    const saved = serializeUiState(withTabs(data));
    const foreign = parseUiState({
      ...saved,
      recordPanelWidth: "wide",
      openRecords: { [data]: 7, [tasks]: "tasks/a.md", "": "x" },
    });
    expect(foreign.openRecords).toEqual({});
    expect(foreign.recordPanelWidth).toBe(RECORD_PANEL_DEFAULT_WIDTH);
    expect(parseUiState({ ...saved, openRecords: [data] }).openRecords).toEqual({});
    expect(
      parseUiState({ ...saved, openRecords: { [data]: "x".repeat(5000) } }).openRecords,
    ).toEqual({});
    expect(parseUiState({ ...saved, recordPanelWidth: 5 }).recordPanelWidth).toBe(
      RECORD_PANEL_MIN_WIDTH,
    );
  });
  it("ignores legacy collectionsGroupBy keys on persisted state", () => {
    const saved = serializeUiState(defaultWorkbenchState());
    expect("collectionsGroupBy" in saved).toBe(false);
    expect(
      SetWorkspaceUiStatePayload.safeParse({ workspaceId: "workspace-a", state: saved }).success,
    ).toBe(true);
    expect(parseUiState({ ...saved, collectionsGroupBy: "none" })).toEqual(parseUiState(saved));
  });
});

describe("fitWorkbenchSidebars", () => {
  it("keeps both sidebars open when the workbench is wide enough", () => {
    const previous = { ...defaultWorkbenchState(), sidebarVisible: true, aboutVisible: false };
    const next = { ...previous, aboutVisible: true };
    expect(fitWorkbenchSidebars(previous, next, 1200)).toBe(next);
  });

  it("closes the left sidebar when opening About on a narrow window", () => {
    const previous = { ...defaultWorkbenchState(), sidebarVisible: true, aboutVisible: false };
    const next = { ...previous, aboutVisible: true };
    expect(fitWorkbenchSidebars(previous, next, 760)).toEqual({
      ...next,
      sidebarVisible: false,
    });
  });

  it("closes About when opening the left sidebar or shrinking a narrow window", () => {
    const previous = { ...defaultWorkbenchState(), sidebarVisible: false, aboutVisible: true };
    const next = { ...previous, sidebarVisible: true };
    expect(fitWorkbenchSidebars(previous, next, 760)).toEqual({
      ...next,
      aboutVisible: false,
    });

    const both = { ...defaultWorkbenchState(), sidebarVisible: true, aboutVisible: true };
    expect(fitWorkbenchSidebars(both, both, 760)).toEqual({
      ...both,
      aboutVisible: false,
    });
  });

  it("caps a single wide sidebar to keep editor room on a narrow window", () => {
    expect(effectivePanelWidth(640, 672, SIDEBAR_MIN_WIDTH)).toBe(292);
    expect(effectivePanelWidth(640, 1400, SIDEBAR_MIN_WIDTH)).toBe(640);
    expect(effectivePanelWidth(640, 0, SIDEBAR_MIN_WIDTH)).toBe(640);
  });

  it("clamps a resize instead of closing About when both sidebars are already open", () => {
    const previous = {
      ...defaultWorkbenchState(),
      sidebarVisible: true,
      aboutVisible: true,
      sidebarWidth: 320,
      aboutWidth: 320,
    };
    const widenedAbout = { ...previous, aboutWidth: 336 };
    expect(fitWorkbenchSidebars(previous, widenedAbout, 1020)).toEqual({
      ...previous,
      aboutWidth: 320,
    });
    const widenedSidebar = { ...previous, sidebarWidth: 336 };
    expect(fitWorkbenchSidebars(previous, widenedSidebar, 1020)).toEqual({
      ...previous,
      sidebarWidth: 320,
    });
  });
});

describe("closed tabs (Reopen closed tab)", () => {
  const paths = (state: WorkbenchState) =>
    state.editorGroups.map((group) => group.tabs.map((tab) => tab.path));
  const split = (activeEditorGroup: string): WorkbenchState => ({
    ...defaultWorkbenchState(),
    editorGroups: [
      { id: "left", tabs: [{ path: "a.md" }, { path: "b.md" }], activeTab: "b.md", size: 0.5 },
      { id: "right", tabs: [{ path: "c.md" }, { path: "d.md" }], activeTab: "c.md", size: 0.5 },
    ],
    activeEditorGroup,
  });
  const requests = (state: WorkbenchState, picks: (groupId: string, path: string) => boolean) =>
    new Map(
      state.editorGroups.flatMap((group) =>
        group.tabs
          .filter((tab) => picks(group.id, tab.path))
          .map((tab) => [tab, group.id] as const),
      ),
    );
  function close(state: WorkbenchState, picks: (groupId: string, path: string) => boolean) {
    const requested = requests(state, picks);
    const closed = recordClosedTabs(state, requested, new Map());
    let next = state;
    for (const group of state.editorGroups) {
      for (const tab of group.tabs.filter((candidate) => requested.get(candidate) === group.id)) {
        next = closeTab(next, group.id, tab.path);
        if (next.editorGroups.find((candidate) => candidate.id === group.id)?.tabs.length === 0)
          next = closeEditorGroup(next, group.id);
      }
    }
    return { closed: closed!, next };
  }

  it("puts a closed tab back in its slot, shown, and never twice", () => {
    const state = activateTab(withTabs("a.md", "b.md", "c.md"), DEFAULT_EDITOR_GROUP_ID, "b.md");
    const { closed, next } = close(state, (_, path) => path === "b.md");
    expect(paths(next)).toEqual([["a.md", "c.md"]]);
    const reopened = reopenClosedTabs(next, closed)!;
    expect(paths(reopened.state)).toEqual([["a.md", "b.md", "c.md"]]);
    expect(reopened.shown).toEqual({ groupId: DEFAULT_EDITOR_GROUP_ID, path: "b.md" });
    expect(paths(reopenClosedTabs(reopened.state, closed)!.state)).toEqual([
      ["a.md", "b.md", "c.md"],
    ]);
  });

  it("brings back what Close others closed in order, and leaves the kept tab shown", () => {
    const state = activateTab(
      withTabs("a.md", "b.md", "c.md", "d.md"),
      DEFAULT_EDITOR_GROUP_ID,
      "c.md",
    );
    const { closed, next } = close(state, (_, path) => path !== "c.md");
    const reopened = reopenClosedTabs(next, closed)!;
    expect(paths(reopened.state)).toEqual([["a.md", "b.md", "c.md", "d.md"]]);
    expect(reopened.state.editorGroups[0].activeTab).toBe("c.md");
    expect(reopened.shown).toBeNull();
  });

  it("brings a split's tabs back in reading order once Close all left one group", () => {
    const { closed, next } = close(split("left"), () => true);
    expect(next.editorGroups.map((group) => group.id)).toEqual(["right"]);
    const reopened = reopenClosedTabs(next, closed)!;
    expect(paths(reopened.state)).toEqual([["a.md", "b.md", "c.md", "d.md"]]);
    expect(reopened.shown).toEqual({ groupId: "right", path: "b.md" });
  });

  it("puts a closed right group's tabs after the focused group's own", () => {
    const { closed, next } = close(split("right"), (groupId) => groupId === "right");
    const reopened = reopenClosedTabs(next, closed)!;
    expect(paths(reopened.state)).toEqual([["a.md", "b.md", "c.md", "d.md"]]);
    expect(reopened.shown).toEqual({ groupId: "left", path: "c.md" });
  });

  it("changes nothing when the tabs would push others out under the tab limit", () => {
    const full = Array.from({ length: MAX_OPEN_TABS }, (_, index) => `f${index}.md`);
    const { closed, next } = close(
      withTabs(...full),
      (_, path) => path === "f1.md" || path === "f2.md",
    );
    const refilled = openTab(openTab(next, "x.md"), "y.md");
    expect(allTabs(refilled)).toHaveLength(MAX_OPEN_TABS);
    expect(reopenClosedTabs(refilled, closed)).toBeNull();
    expect(reopenClosedTabs(openTab(next, "x.md"), closed)).toBeNull();
  });

  it("changes nothing when a tab it puts back would push out another it put back", () => {
    const full = Array.from({ length: MAX_OPEN_TABS }, (_, index) => `f${index}.md`);
    const { closed, next } = close(
      withTabs(...full),
      (_, path) => path === "f0.md" || path === "f1.md",
    );
    expect(reopenClosedTabs(openTab(next, "x.md"), closed)).toBeNull();
  });

  it("changes nothing when every open tab shows in its own group", () => {
    const { closed, next } = close(split("left"), (_, path) => path === "a.md");
    const full: WorkbenchState = {
      ...next,
      editorGroups: Array.from({ length: MAX_OPEN_TABS }, (_, index) => ({
        id: `g${index}`,
        tabs: [{ path: "c.md" }],
        activeTab: "c.md",
        size: 1 / MAX_OPEN_TABS,
      })),
      activeEditorGroup: "g0",
    };
    expect(reopenClosedTabs(full, closed)).toBeNull();
  });

  it("shows a closed app where it has since been opened again", () => {
    const app = siteTabPath("apps/trip-form");
    const state = split("left");
    state.editorGroups[0].tabs.push({ path: app });
    state.editorGroups[0].activeTab = app;
    const { closed, next } = close(state, (_, path) => path === app);
    const reopened = reopenClosedTabs(openTabInBackground(next, app, "right"), closed)!;
    expect(paths(reopened.state)).toEqual([
      ["a.md", "b.md"],
      ["c.md", "d.md", app],
    ]);
    expect(reopened.shown).toEqual({ groupId: "right", path: app });
  });

  it("records a typed new page as the file it became, and no untouched page", () => {
    const state = withTabs("a.md", newPageTabPath("typed", ""), newPageTabPath("blank", ""));
    const typed = state.editorGroups[0].tabs[1];
    const requested = requests(state, (_, path) => path !== "a.md");
    expect(recordClosedTabs(state, requested, new Map([[typed, "Plan.md"]]))?.tabs).toEqual([
      { groupId: DEFAULT_EDITOR_GROUP_ID, path: "Plan.md", index: 1, shown: true },
    ]);
    expect(recordClosedTabs(state, requested, new Map())).toBeNull();
  });

  it("follows a rename, forgets a deleted path, and drops a close with nothing left", () => {
    const at = (path: string, index: number) => ({
      groupId: DEFAULT_EDITOR_GROUP_ID,
      path,
      index,
      shown: index === 0,
    });
    const stack: ClosedTabs[] = [
      { groups: [DEFAULT_EDITOR_GROUP_ID], tabs: [at("gone.md", 0)] },
      {
        groups: [DEFAULT_EDITOR_GROUP_ID],
        tabs: [at("old.md", 0), at(collectionTabPath("old.csv"), 1)],
      },
    ];
    const remapped = remapClosedTabs(stack, (path) =>
      path === "gone.md" ? null : path.replace("old", "new"),
    );
    expect(remapped).toEqual([
      {
        groups: [DEFAULT_EDITOR_GROUP_ID],
        tabs: [at("new.md", 0), at(collectionTabPath("new.csv"), 1)],
      },
    ]);
  });
});

describe("tabFilePath", () => {
  it("gives the file or folder a tab shows, and nothing for a view", () => {
    expect(tabFilePath(parseTab("notes/a.md"))).toBe("notes/a.md");
    expect(tabFilePath(parseTab(collectionTabPath("trip/Itinerary")))).toBe("trip/Itinerary");
    expect(
      tabFilePath(
        parseTab(
          transactionalCollectionTabPath(
            "trip/dataset.json",
            "00000000-0000-4000-8000-000000000002",
          ),
        ),
      ),
    ).toBe("trip");
    expect(tabFilePath(parseTab(chatTabPath({ kind: "home" })))).toBeNull();
  });
});
