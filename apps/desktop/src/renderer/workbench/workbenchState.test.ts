import { describe, expect, it } from "vitest";
import { projectTreePath } from "./file-tree-optimistic";
import {
  parseTab,
  TAB_KINDS,
  activateTab,
  activeTabPath,
  allTabs,
  closeTab,
  closeEditorGroup,
  collectionTabPath,
  transactionalCollectionTabPath,
  createEditorGroupRight,
  defaultWorkbenchState,
  fitWorkbenchSidebars,
  DEFAULT_EDITOR_GROUP_ID,
  CHATS_TAB_PATH,
  chatTabPath,
  momentDiffTabPath,
  versionCompareTabPath,
  GRAPH_TAB_PATH,
  newPageTabPath,
  openMomentDiff,
  openTab,
  openTabBeside,
  pruneMissingRestoredTabs,
  MAX_OPEN_RECORD_CHARS,
  MAX_OPEN_TABS,
  mergeSavedTabs,
  setCollectionOpenRecord,
  setRecordPanelWidth,
  recordClosedTabs,
  reorderEditorGroup,
  remapClosedTabs,
  remapWorkbenchPaths,
  reopenClosedTabs,
  tabFilePath,
  resizeEditorGroups,
  siteTabPath,
  moveTabToGroup,
  moveTabToNewGroup,
  focusEditorGroup,
  type ClosedTabs,
  type WorkbenchState,
} from "./workbenchState";

function withTabs(...paths: string[]): WorkbenchState {
  return paths.reduce((state, path) => openTab(state, path), defaultWorkbenchState());
}

describe("openTabBeside", () => {
  const app = siteTabPath("apps/trip");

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
  it("closing the active tab returns to the tab the group showed before it", () => {
    let state = withTabs("a.md", "b.md", "c.md", "d.md");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "b.md");
    state = activateTab(state, DEFAULT_EDITOR_GROUP_ID, "a.md");
    const followed = openTab(state, "e.md");
    expect(activeTabPath(closeTab(followed, DEFAULT_EDITOR_GROUP_ID, "e.md"))).toBe("a.md");
    // A tab closed since is skipped for the one shown before it.
    const skipped = closeTab(followed, DEFAULT_EDITOR_GROUP_ID, "a.md");
    expect(activeTabPath(closeTab(skipped, DEFAULT_EDITOR_GROUP_ID, "e.md"))).toBe("b.md");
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
});

describe("tab path classification", () => {
  it("classifies app, removed, graph, and ordinary file paths", () => {
    const sitePath = siteTabPath("client-portal");
    const removedPath = "tab://retired-dashboard/client-portal";

    expect(parseTab(sitePath).kind).toBe("site");
    expect(parseTab(removedPath).kind).toBe("removed");
    expect(parseTab(GRAPH_TAB_PATH).kind).toBe("graph");
    expect(parseTab("notes/tab://app/a.md").kind).toBe("file");
    expect(parseTab("notes/a.md").kind).toBe("file");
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

  it("closes an app's tab when its folder is deleted, and follows the folder when it moves", () => {
    const app = siteTabPath("new-app");
    const state = withTabs(app, "notes.md");
    const deleted = remapWorkbenchPaths(state, (path) =>
      projectTreePath(path, [{ id: "1", kind: "delete-folder", path: "new-app" }]),
    );
    expect(allTabs(deleted).map((tab) => tab.path)).toEqual(["notes.md"]);
    expect(
      remapClosedTabs(
        [
          {
            groups: [DEFAULT_EDITOR_GROUP_ID],
            tabs: [{ path: app, groupId: DEFAULT_EDITOR_GROUP_ID, index: 0, shown: true }],
          },
        ],
        (path) => projectTreePath(path, [{ id: "1", kind: "delete-folder", path: "new-app" }]),
      ),
    ).toEqual([]);
    const moved = remapWorkbenchPaths(state, (path) =>
      projectTreePath(path, [
        { id: "2", kind: "folder", fromPath: "new-app", toPath: "apps/new-app" },
      ]),
    );
    expect(allTabs(moved).map((tab) => tab.path)).toEqual([
      siteTabPath("apps/new-app"),
      "notes.md",
    ]);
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

  it("never touches a tab opened this session, whatever the listing says", () => {
    const state = withTabs("restored.md", "opened-now.md");
    const pruned = pruneMissingRestoredTabs(state, restored("restored.md"), () => false);
    expect(allTabs(pruned).map((tab) => tab.path)).toEqual(["opened-now.md"]);
    expect(activeTabPath(pruned)).toBe("opened-now.md");
  });
});

describe("the record a Collection tab shows open, and the record panel's width", () => {
  const data = transactionalCollectionTabPath(
    "data/dataset.json",
    "123e4567-e89b-42d3-a456-426614174002",
  );

  it("stores no record whose key is longer than MAX_OPEN_RECORD_CHARS", () => {
    // A Data record's key is its id as JSON. An id of 1024 control characters is 6146 characters there.
    const long = JSON.stringify("\u0001".repeat(1024));
    expect(long.length).toBeGreaterThan(MAX_OPEN_RECORD_CHARS);
    let state = setCollectionOpenRecord(withTabs(data, "a.md"), data, "7");
    // The tab shows that record now, so the one saved before it does not come back in its place.
    state = setCollectionOpenRecord(state, data, long);
    expect(state.openRecords).toEqual({});
    expect(setCollectionOpenRecord(state, data, long)).toBe(state);
    const longest = "x".repeat(MAX_OPEN_RECORD_CHARS);
    state = setCollectionOpenRecord(state, data, longest);
    expect(state.openRecords).toEqual({ [data]: longest });
    state = setRecordPanelWidth(state, 512);
    expect(state.recordPanelWidth).toBe(512);
  });
});

describe("fitWorkbenchSidebars", () => {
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

  it("restores the removed widget's width and selected record, keeping its neighbors' work", () => {
    const path = transactionalCollectionTabPath(
      "Feedback/dataset.json",
      "00000000-0000-4000-8000-000000000002",
    );
    const split = openTabBeside(withTabs(siteTabPath("Form")), path, "records");
    const state = setCollectionOpenRecord(
      resizeEditorGroups(split, DEFAULT_EDITOR_GROUP_ID, "records", 0.38),
      path,
      "entry",
    );
    const { closed, next } = close(state, (id) => id === "records");
    expect(next.openRecords).toEqual({});
    const reopened = reopenClosedTabs(openTab(next, "notes.md"), closed)!;
    expect(paths(reopened.state)).toEqual([[siteTabPath("Form"), "notes.md"], [path]]);
    expect(reopened.state.openRecords[path]).toBe("entry");
    expect(reopened.state.editorGroups.map(({ size }) => size)).toEqual([0.38, 0.62]);
    expect(reopened.shown).toEqual({ groupId: "records", path });
    const three = openTabBeside(state, "Today.md", "today");
    const removed = close(three, (id) => id === "records");
    const reordered = reorderEditorGroup(removed.next, "today", 0);
    expect(paths(reopenClosedTabs(reordered, removed.closed)!.state)).toEqual([
      ["Today.md"],
      [path],
      [siteTabPath("Form")],
    ]);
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
