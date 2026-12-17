import { describe, expect, it } from "vitest";
import { editorTabTestId } from "../../testPins";
import {
  allTabs,
  defaultWorkbenchState,
  openTab,
  parseTab,
  pruneMissingRestoredTabs,
  TAB_KINDS,
  tabPath,
} from "./workbenchState";

const dataset = "tab://data-collection/data%2Fdataset.json/123e4567-e89b-42d3-a456-426614174002";
const rows = [
  ["file", "notes/旅.md", ["旅", "notes/旅.md", "旅"], ["旅", "notes/旅.md", "旅"]],
  ["home", "tab://home", ["Home", "Workspace home", "Home"], ["Home", "Workspace home", "Home"]],
  [
    "graph",
    "tab://graph",
    ["Graph", "Workspace graph", "Graph"],
    ["Graph", "Workspace graph", "Graph"],
  ],
  [
    "history",
    "tab://history",
    ["History", "Workspace history", "History"],
    ["History", "Workspace history", "History"],
  ],
  [
    "chat",
    "tab://chats",
    ["Chats", "Chats", "Chats"],
    ["folder/Label", "folder/Label", "folder/Label"],
  ],
  [
    "chat",
    "tab://chats/new",
    ["New message", "New message", "New message"],
    ["folder/Label", "folder/Label", "folder/Label"],
  ],
  [
    "chat",
    "tab://chats/channel/team%2Fone",
    ["Chat", "Chat", "Chat"],
    ["folder/Label", "folder/Label", "folder/Label"],
  ],
  [
    "chat",
    "tab://chats/dm/person%20one",
    ["Chat", "Chat", "Chat"],
    ["folder/Label", "folder/Label", "folder/Label"],
  ],
  [
    "site",
    "tab://app/apps%2Ftrip",
    ["trip", "apps/trip", "trip"],
    ["folder/Label", "apps/trip", "folder/Label"],
  ],
  [
    "momentDiff",
    "tab://moment-diff/moment%20one",
    ["History change", "History change", "History change"],
    ["Changes to Label", "Changes to folder/Label", "Changes to Label"],
  ],
  [
    "versionCompare",
    "tab://versions/compare/try%2Fone",
    ["Compare with Main", "Compare this version with Main", "Compare with Main"],
    ["Compare with Main", "Compare this version with Main", "Compare with Main"],
  ],
  [
    "collection",
    "tab://collection/notes%2F%E6%97%85",
    ["旅", "notes/旅", "旅"],
    ["旅", "notes/旅", "旅"],
  ],
  [
    "transactionalCollection",
    dataset,
    ["data", "data", "data"],
    ["folder/Label", "Collection: folder/Label", "folder/Label"],
  ],
] as const;

describe("typed tab parity with the persisted ids and surface strings on main", () => {
  it("names a restored Data Collection by folder until its table is listed", () => {
    const tab = parseTab(dataset);
    const rules = TAB_KINDS[tab.kind];
    expect(rules.title(tab)).toBe("data");
    expect(rules.explorerTitle(tab)).toBe("data");
    expect(rules.title(tab, "Volunteers")).toBe("Volunteers");
    expect(rules.tooltip(tab, "Volunteers")).toBe("Collection: Volunteers");
  });
  it.each(rows)("round-trips %s at %s", (kind, path) => {
    const tab = parseTab(path);
    expect(tab.kind).toBe(kind);
    expect(tabPath(tab)).toBe(path);
    expect(TAB_KINDS[tab.kind].singleton).toBe(kind === "chat" || kind === "site");
  });
  it.each([
    "tab://chats/dm/%ZZ",
    "tab://data-collection/bad/bad",
    "tab://retired/x",
    "dohc://graph",
  ])("never treats unrecognized %s as a file", (path) => {
    expect(parseTab(path).kind).toBe("removed");
    expect(editorTabTestId(path)).toBe(`tab-${path}`);
  });
  it("keeps a file whose path contains the old scheme", () => {
    expect(parseTab("notes/dohc://example.md").kind).toBe("file");
  });
  it("prunes restored files but retains every virtual kind and current-session file", () => {
    const paths = rows.map((row) => row[1]);
    let state = defaultWorkbenchState();
    for (const path of [...paths, "new.md"]) state = openTab(state, path);
    const pruned = pruneMissingRestoredTabs(state, new Set(paths), () => false);
    expect(allTabs(pruned).map((tab) => tab.path)).toEqual([
      ...paths.filter((path) => path !== "notes/旅.md"),
      "new.md",
    ]);
  });
});
