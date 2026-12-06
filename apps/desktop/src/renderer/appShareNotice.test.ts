import { describe, expect, it, vi } from "vitest";
import { appShareNotices, type DeclaredAppSite } from "./appShareNotice";

const v1Dataset = (name: string, folder: string) =>
  JSON.stringify({
    formatVersion: 1,
    datasetId: "11111111-1111-4111-8111-111111111111",
    name,
    schemaPath: `${folder}/schema.sql`,
    operationsPath: `${folder}/operations.js`,
    tables: [
      {
        tableId: "22222222-2222-4222-8222-222222222222",
        name: "Items",
        sqlName: "items",
        primaryKey: "id",
        fields: [
          {
            fieldId: "33333333-3333-4333-8333-333333333333",
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: "55555555-5555-4555-8555-555555555555",
        name: "listItems",
        label: "List items",
        tableId: "22222222-2222-4222-8222-222222222222",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: ["33333333-3333-4333-8333-333333333333"],
      },
    ],
  });

const v2Dataset = (name: string, extra: Record<string, string> = {}) =>
  JSON.stringify({
    formatVersion: 2,
    datasetId: "44444444-4444-4444-8444-444444444444",
    name,
    ...extra,
    tables: [
      {
        name: "Items",
        sqlName: "items",
        primaryKey: "id",
        fields: [{ name: "ID", sqlColumn: "id", type: "text" }],
      },
    ],
    operations: [{ name: "listItems", table: "items", kind: "read", fields: ["id"] }],
  });

const files: Record<string, string> = {
  "budget/dataset.json": v1Dataset("Budget", "budget"),
  "roadmap/dataset.json": v2Dataset("Roadmap"),
  "lightbox/proofing/dataset.json": v2Dataset("Lightbox proofing", {
    schemaPath: "schema.sql",
    operationsPath: "operations.js",
  }),
  "tournament/dataset.json": v2Dataset("Tournament"),
  "control-tower/expenses/dataset.json": v2Dataset("Expenses"),
  "control-tower/workouts/dataset.json": v2Dataset("Workouts"),
};

const read = async (path: string) => {
  const text = files[path];
  if (text === undefined) throw new Error("missing");
  return text;
};

const sites: DeclaredAppSite[] = [
  {
    root: "trip/app",
    declaredCollections: { datasetPaths: ["budget/dataset.json"], collectionPaths: [] },
  },
  {
    root: "signup/app",
    declaredCollections: { datasetPaths: [], collectionPaths: ["signup/responses"] },
  },
  {
    root: "roadmap-pm",
    declaredCollections: { datasetPaths: ["roadmap/dataset.json"], collectionPaths: [] },
  },
  {
    root: "lightbox",
    declaredCollections: { datasetPaths: ["lightbox/proofing/dataset.json"], collectionPaths: [] },
  },
  {
    root: "lightbox/portal",
    declaredCollections: { datasetPaths: ["lightbox/proofing/dataset.json"], collectionPaths: [] },
  },
  {
    root: "tournament",
    declaredCollections: {
      datasetPaths: ["tournament/dataset.json", "budget/dataset.json"],
      collectionPaths: [],
    },
  },
  {
    root: "tournament/spectator",
    declaredCollections: { datasetPaths: ["tournament/dataset.json"], collectionPaths: [] },
  },
  {
    root: "control-tower",
    declaredCollections: {
      datasetPaths: ["control-tower/expenses/dataset.json", "control-tower/workouts/dataset.json"],
      collectionPaths: [],
    },
  },
  { root: "plain" },
];

describe("appShareNotices", () => {
  it("reports shared and unshared rules files for v1 and v2 Collections", async () => {
    expect(await appShareNotices(["trip/app"], sites, read)).toEqual([
      {
        kind: "dataset",
        apps: ["trip/app"],
        datasetPath: "budget/dataset.json",
        name: "Budget",
        shared: [],
        unshared: ["budget/dataset.json", "budget/schema.sql", "budget/operations.js"],
        unresolved: false,
      },
    ]);
    expect(await appShareNotices(["roadmap-pm"], sites, read)).toEqual([
      {
        kind: "dataset",
        apps: ["roadmap-pm"],
        datasetPath: "roadmap/dataset.json",
        name: "Roadmap",
        shared: [],
        unshared: ["roadmap/dataset.json", "roadmap/schema.sql", "roadmap/operations.js"],
        unresolved: false,
      },
    ]);
    expect(
      await appShareNotices(["lightbox/portal", "lightbox/proofing/schema.sql"], sites, read),
    ).toEqual([
      {
        kind: "dataset",
        apps: ["lightbox/portal"],
        datasetPath: "lightbox/proofing/dataset.json",
        name: "Lightbox proofing",
        shared: ["lightbox/proofing/schema.sql"],
        unshared: ["lightbox/proofing/dataset.json", "lightbox/proofing/operations.js"],
        unresolved: false,
      },
    ]);
  });

  it("matches only the deepest nested site, ignores Collection subfolders, and deduplicates shared parent folders", async () => {
    expect(await appShareNotices(["tournament/spectator"], sites, read)).toEqual([
      {
        kind: "dataset",
        apps: ["tournament/spectator"],
        datasetPath: "tournament/dataset.json",
        name: "Tournament",
        shared: [],
        unshared: ["tournament/dataset.json", "tournament/schema.sql", "tournament/operations.js"],
        unresolved: false,
      },
    ]);
    expect(await appShareNotices(["control-tower/expenses"], sites, read)).toEqual([]);
    const reads = vi.fn(read);
    expect(await appShareNotices(["lightbox"], sites, reads)).toEqual([
      {
        kind: "dataset",
        apps: ["lightbox", "lightbox/portal"],
        datasetPath: "lightbox/proofing/dataset.json",
        name: "Lightbox proofing",
        shared: [
          "lightbox/proofing/dataset.json",
          "lightbox/proofing/schema.sql",
          "lightbox/proofing/operations.js",
        ],
        unshared: [],
        unresolved: false,
      },
    ]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("handles workspace-root apps, non-canonical path spellings, and unreadable descriptors", async () => {
    const rootSite: DeclaredAppSite[] = [
      {
        root: ".",
        declaredCollections: { datasetPaths: ["budget/dataset.json"], collectionPaths: [] },
      },
    ];
    expect(await appShareNotices(["./frontend.ts"], rootSite, read)).toMatchObject([
      {
        apps: ["."],
        datasetPath: "budget/dataset.json",
        name: "Budget",
        shared: [],
      },
    ]);
    expect(await appShareNotices(["budget"], rootSite, read)).toEqual([]);
    expect(await appShareNotices(["trip\\app", "budget/"], sites, read)).toEqual([
      {
        kind: "dataset",
        apps: ["trip/app"],
        datasetPath: "budget/dataset.json",
        name: "Budget",
        shared: ["budget/dataset.json", "budget/schema.sql", "budget/operations.js"],
        unshared: [],
        unresolved: false,
      },
    ]);
    const broken = () => Promise.reject(new Error("missing"));
    expect(await appShareNotices(["trip/app", "budget/dataset.json"], sites, broken)).toEqual([
      {
        kind: "dataset",
        apps: ["trip/app"],
        datasetPath: "budget/dataset.json",
        name: null,
        shared: ["budget/dataset.json"],
        unshared: [],
        unresolved: true,
      },
    ]);
  });

  it("distinguishes all document Collection records, selected records, and metadata-only files", async () => {
    expect(await appShareNotices(["signup/app"], sites, read)).toEqual([
      {
        kind: "collection",
        apps: ["signup/app"],
        collectionPath: "signup/responses",
        records: "none",
      },
    ]);
    expect(
      await appShareNotices(["signup/app", "signup/responses/collection.yaml"], sites, read),
    ).toEqual([
      {
        kind: "collection",
        apps: ["signup/app"],
        collectionPath: "signup/responses",
        records: "none",
      },
    ]);
    expect(
      await appShareNotices(["signup/app", "signup/responses/ana.md"], sites, read),
    ).toMatchObject([{ records: "some" }]);
    expect(await appShareNotices(["signup"], sites, read)).toMatchObject([{ records: "all" }]);
  });

  it("reads nothing for apps without Collections or paths outside any app", async () => {
    const reads = vi.fn(read);
    expect(await appShareNotices(["plain"], sites, reads)).toEqual([]);
    expect(await appShareNotices(["notes"], sites, reads)).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });
});
