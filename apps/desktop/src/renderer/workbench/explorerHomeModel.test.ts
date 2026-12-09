import { describe, expect, it } from "vitest";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  appRootFromPin,
  canonicalPinKey,
  partitionCollectionsByApp,
  pinnedRows,
  unavailableWords,
  type HomeLookup,
} from "./explorerHomeModel";
import { tabMark } from "./tabGlyph";
import { collectionTabPath, siteTabPath } from "./workbenchState";

const lookup = (overrides: Partial<HomeLookup> = {}): HomeLookup => ({
  files: new Map([["notes/plan.md", { path: "notes/plan.md", kind: "file" }]]),
  folders: new Set(["notes", "trips"]),
  collectionFolders: new Set(["crm"]),
  apps: new Map([["apps/trip", { title: "Trip planner" }]]),
  dataCollections: [],
  ...overrides,
});

describe("pins", () => {
  it("names the App a pin stands for, by tab or by a folder that holds an App", () => {
    const isApp = (path: string) => path === "apps/trip";
    expect(appRootFromPin(siteTabPath("apps/trip"))).toBe("apps/trip");
    expect(appRootFromPin("apps/trip", isApp)).toBe("apps/trip");
    expect(appRootFromPin("apps/trip")).toBeNull();
    expect(appRootFromPin("notes/plan.md", isApp)).toBeNull();
    expect(appRootFromPin(collectionTabPath("crm"), isApp)).toBeNull();
    expect(canonicalPinKey("apps/trip", isApp)).toBe(siteTabPath("apps/trip"));
    expect(canonicalPinKey(siteTabPath("apps/trip"))).toBe(siteTabPath("apps/trip"));
    expect(canonicalPinKey("notes/plan.md", isApp)).toBe("notes/plan.md");
  });

  it("shows an App pinned both by its root and by its tab once, apps first", () => {
    const rows = pinnedRows(
      ["apps/trip"],
      ["notes/plan.md", siteTabPath("apps/trip"), "apps/trip"],
      lookup(),
    );
    expect(rows.map((row) => [row.label, row.open, row.pin])).toEqual([
      ["Trip planner", siteTabPath("apps/trip"), siteTabPath("apps/trip")],
      ["plan", "notes/plan.md", "notes/plan.md"],
    ]);
  });

  it("dedupes an App pinned only in the workspace, by tab and by folder", () => {
    const rows = pinnedRows([], [siteTabPath("apps/trip"), "apps/trip"], lookup());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      label: "Trip planner",
      glyph: { glyph: "app" },
      menu: { path: "apps/trip", kind: "folder", object: true },
    });
  });

  it("keeps a pinned App out until the Apps read knows it", () => {
    expect(pinnedRows(["apps/trip"], [], lookup({ apps: new Map() }))).toEqual([]);
  });

  it("leaves out pins the workspace no longer has", () => {
    expect(
      pinnedRows(["apps/gone"], [siteTabPath("apps/gone"), "notes/gone.md"], lookup()),
    ).toEqual([]);
  });
});

describe("unavailableWords", () => {
  const entry = { datasetId: "d", datasetPath: null, tableId: "t", name: "Leads" };

  it("says what to fix for each reason a Collection cannot open", () => {
    expect(
      unavailableWords({ ...entry, datasetAddressStatus: "ambiguous", datasetPaths: ["a", "b"] }),
    ).toMatchObject({ detail: "2 dataset.json files", fix: ["a", "b"] });
    expect(
      unavailableWords({ ...entry, datasetAddressStatus: "unreadable", datasetPaths: ["a"] }),
    ).toMatchObject({ detail: "Cannot read dataset.json", fix: ["a"] });
    expect(unavailableWords({ ...entry, datasetAddressStatus: "missing" })).toEqual({
      detail: "Not in this share",
      unavailable:
        "This share does not include the Collection's dataset.json. Ask the owner to include it.",
    });
  });
});

describe("partitionCollectionsByApp", () => {
  const data = [
    { datasetId: "d1", datasetPath: "shared/dataset.json", tableId: "t1", name: "Shared" },
    { datasetId: "d2", datasetPath: "apps/island/dataset.json", tableId: "t2", name: "Things" },
    { datasetId: "d3", datasetPath: "expenses/dataset.json", tableId: "t3", name: "Expenses" },
  ];
  const workspaceApps = [
    {
      root: "apps/island",
      title: "Island",
      authority: { kind: "workspace" as const },
      declaredCollections: { datasetPaths: ["shared/dataset.json"], collectionPaths: [] },
    },
    {
      root: "apps/other",
      title: "Other",
      authority: { kind: "workspace" as const },
      declaredCollections: { datasetPaths: ["shared/dataset.json"], collectionPaths: [] },
    },
    {
      root: "shared-with-me/alice/ext",
      title: "External",
      authority: { kind: "share" as const, mountRoot: "shared-with-me/alice" },
      declaredCollections: { datasetPaths: ["expenses/dataset.json"], collectionPaths: [] },
    },
  ];

  it("partitions declared and co-located Collections into byApp and keeps the rest standalone", () => {
    const result = partitionCollectionsByApp(data, new Set(["tasks", "apps/island/notes"]), {
      groupBy: "app",
      apps: workspaceApps,
    });
    expect(result.byApp.get("apps/island")?.map((r) => r.label)).toEqual([
      "Shared",
      "Things",
      "notes",
    ]);
    expect(result.byApp.get("apps/other")?.map((r) => r.label)).toEqual(["Shared"]);
    expect(result.byApp.has("shared-with-me/alice/ext")).toBe(false);
    expect(result.standalone.map((r) => r.label)).toEqual(["Expenses", "tasks"]);
  });

  it("returns all Collections as standalone when groupBy is none", () => {
    const result = partitionCollectionsByApp(data, new Set(["tasks"]), {
      groupBy: "none",
      apps: workspaceApps,
    });
    expect(result.byApp.size).toBe(0);
    expect(result.standalone.map((r) => r.label)).toEqual([
      "Shared",
      "Things",
      "Expenses",
      "tasks",
    ]);
  });
});

describe("HTML files", () => {
  it("open as code with their own glyph in Files and tabs", () => {
    for (const path of ["chart.html", "deck/slides.HTM"]) {
      expect(fileKindForPath(path)).toMatchObject({ displayKind: "code", glyphId: "globe" });
      expect(tabMark(path, undefined).glyph).toBe("html");
    }
    expect(fileKindForPath("main.ts").glyphId).toBe("file-code");
    expect(tabMark("main.ts", undefined).glyph).toBe("code");
  });
});
