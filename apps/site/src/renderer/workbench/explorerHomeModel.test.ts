import { describe, expect, it } from "vitest";
import {
  appRootFromPin,
  canonicalPinKey,
  partitionCollectionsByApp,
  pinnedRows,
  type HomeLookup,
} from "./explorerHomeModel";
import {
  collectionTabPath,
  siteTabPath,
} from "../../../../desktop/src/renderer/workbench/workbenchState";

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

  it("dedupes an App pinned only in the workspace, by tab and by folder", () => {
    const rows = pinnedRows([], [siteTabPath("apps/trip"), "apps/trip"], lookup());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      label: "Trip planner",
      glyph: { glyph: "app" },
      menu: { path: "apps/trip", kind: "folder", object: true },
    });
  });

  it("leaves out pins the workspace no longer has", () => {
    expect(
      pinnedRows(["apps/gone"], [siteTabPath("apps/gone"), "notes/gone.md"], lookup()),
    ).toEqual([]);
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
    const result = partitionCollectionsByApp(
      data,
      new Set(["tasks", "apps/island/notes"]),
      workspaceApps,
    );
    expect(result.byApp.get("apps/island")?.map((r) => r.label)).toEqual([
      "Shared",
      "Things",
      "notes",
    ]);
    expect(result.byApp.get("apps/other")?.map((r) => r.label)).toEqual(["Shared"]);
    expect(result.byApp.has("shared-with-me/alice/ext")).toBe(false);
    expect(result.standalone.map((r) => r.label)).toEqual(["Expenses", "tasks"]);
  });

  it("includes share-authority Apps when includeShareApps is set (share views)", () => {
    const result = partitionCollectionsByApp(data, new Set(["tasks"]), workspaceApps, {
      includeShareApps: true,
    });
    expect(result.byApp.get("shared-with-me/alice/ext")?.map((r) => r.label)).toEqual(["Expenses"]);
    expect(result.standalone.map((r) => r.label)).toEqual(["tasks"]);
  });
});
