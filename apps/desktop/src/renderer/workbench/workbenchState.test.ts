import { describe, expect, it } from "vitest";
import {
  chatTabPath,
  collectionTabPath,
  GRAPH_TAB_PATH,
  parseTab,
  siteTabPath,
  TAB_KINDS,
  tabFilePath,
  transactionalCollectionTabPath,
} from "./workbenchState";

describe("tab path classification", () => {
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
