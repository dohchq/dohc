import { describe, expect, it } from "vitest";
import { A, B, memberVersion, version } from "../server/testApps";
import type { WorkspaceFile } from "../server/workspaceReads";
import {
  appGroups,
  buildHomeTree,
  currentApp,
  FILES_SHOWN,
  flattenHomeTree,
  homeRows,
  replacingReview,
  revealedPages,
  unsentOnly,
} from "./homeModel";

const file = (path: string): WorkspaceFile => ({
  path,
  objectId: `object:${path}`,
  page: path.endsWith(".md"),
});
const names = (rows: readonly { name: string; depth?: number }[]) =>
  rows.map((row) => `${"  ".repeat(row.depth ?? 0)}${row.name}`);

describe("Home's rows", () => {
  const files = [
    "trip/days.md",
    "trip/budget.md",
    "trip/stays/porto.md",
    "notes.md",
    "Agenda 10.md",
    "Agenda 9.md",
    "photo.jpg",
    "trip/map.png",
    "trip/route.excalidraw",
    "people/dataset.json",
    "people/maya.md",
  ].map(file);

  it("pass on only the pages a change of rows reveals", () => {
    const passed = new Set<string>();
    expect(revealedPages(homeRows(files, new Set()).pages, passed)).toEqual([
      "Agenda 9.md",
      "Agenda 10.md",
      "notes.md",
    ]);
    expect(revealedPages(homeRows(files, new Set(["trip"])).pages, passed)).toEqual([
      "trip/budget.md",
      "trip/days.md",
    ]);
    expect(revealedPages(homeRows(files, new Set(["trip"])).pages, passed)).toEqual([]);
  });

  it("nest pages in the folders that hold them, folders first, by the name each row shows", () => {
    expect(names(homeRows(files, new Set()).pages)).toEqual([
      "trip",
      "Agenda 9",
      "Agenda 10",
      "notes",
    ]);
    expect(names(homeRows(files, new Set(["trip", "trip/stays"])).pages)).toEqual([
      "trip",
      "  stays",
      "    porto",
      "  budget",
      "  days",
      "Agenda 9",
      "Agenda 10",
      "notes",
    ]);
  });

  it("hand back the same row objects when a folder opens or closes, except the folder's own", () => {
    const tree = buildHomeTree(files);
    const closed = flattenHomeTree(tree, new Set()).pages;
    const opened = flattenHomeTree(tree, new Set(["trip"])).pages;
    const byKey = new Map(opened.map((row) => [row.key, row]));
    for (const row of closed) {
      if (row.key === "folder:trip") expect(byKey.get(row.key)).not.toBe(row);
      else expect(byKey.get(row.key)).toBe(row);
    }
    expect(byKey.get("folder:trip")).toMatchObject({ open: true, depth: 0 });
    expect(byKey.get("page:trip/days.md")).toMatchObject({ depth: 1 });
    const reclosed = flattenHomeTree(tree, new Set()).pages;
    reclosed.forEach((row, index) => expect(row).toBe(closed[index]));
  });

  it("leave out a Collection's documents, and list the other files by name", () => {
    const { pages, others } = homeRows(files, new Set(["people"]));
    expect(pages.some((row) => row.path.startsWith("people/"))).toBe(false);
    expect(others.shown.map((row) => [row.name, row.kind === "other" ? row.folder : null])).toEqual(
      [
        ["map.png", "trip"],
        ["photo.jpg", ""],
      ],
    );
    expect(others.count).toBe(2);
  });

  it("list Excalidraw files as sketches, apart from the other files", () => {
    const { sketches } = homeRows(files, new Set());
    expect(
      sketches.shown.map((row) => [row.kind, row.name, row.kind === "sketch" ? row.folder : null]),
    ).toEqual([["sketch", "route.excalidraw", "trip"]]);
    expect(sketches.count).toBe(1);
  });

  it("show the first other files and count them all, and show every other file when asked", () => {
    const many = Array.from({ length: FILES_SHOWN + 5 }, (_, index) => file(`data/${index}.csv`));
    const { others } = homeRows(many, new Set());
    expect(others.shown).toHaveLength(FILES_SHOWN);
    expect(others.count).toBe(FILES_SHOWN + 5);
    const expanded = homeRows(many, new Set(), { showAllOthers: true });
    expect(expanded.others.shown).toHaveLength(FILES_SHOWN + 5);
  });

  it("carries objectId on page, sketch, and other rows", () => {
    const rows = homeRows(files, new Set());
    expect(rows.pages.find((row) => row.kind === "page" && row.path === "notes.md")).toMatchObject({
      objectId: "object:notes.md",
    });
    expect(rows.sketches.shown[0]).toMatchObject({
      kind: "sketch",
      path: "trip/route.excalidraw",
      objectId: "object:trip/route.excalidraw",
    });
  });

  it("excludes only listed Document Collection manifests and direct markdown records, keeping nested pages, sketches, and other files", () => {
    const withDocs = [
      ...files,
      file("tasks/collection.yaml"),
      file("tasks/first.md"),
      file("tasks/notes/meeting.md"),
      file("tasks/plan.excalidraw"),
      file("tasks/budget.csv"),
    ];
    const ownerRows = homeRows(withDocs, new Set(["tasks", "tasks/notes"]), {
      documentCollections: new Set(["tasks"]),
    });
    expect(ownerRows.pages.some((r) => r.path === "tasks/first.md")).toBe(false);
    expect(ownerRows.pages.some((r) => r.path === "tasks/notes/meeting.md")).toBe(true);
    expect(ownerRows.sketches.shown.some((r) => r.path === "tasks/plan.excalidraw")).toBe(true);
    expect(ownerRows.others.shown.some((r) => r.path === "tasks/collection.yaml")).toBe(false);
    expect(ownerRows.others.shown.some((r) => r.path === "tasks/budget.csv")).toBe(true);

    const unlistedRows = homeRows(withDocs, new Set(["tasks"]));
    expect(unlistedRows.pages.some((r) => r.path === "tasks/first.md")).toBe(true);
  });
});

describe("Home's apps", () => {
  const C = "c".repeat(64);
  const D = "d".repeat(64);
  const E = "e".repeat(64);

  const rows = (groups: ReturnType<typeof appGroups>) =>
    groups.map(({ key, app, update, approvedBefore }) =>
      update
        ? [key, app.publicationId, approvedBefore, update.publicationId]
        : [key, app.publicationId, approvedBefore],
    );
  const owned = (publicationId: string, approved: boolean, createdAtMs?: number) => ({
    ...version(publicationId, approved, "events/signup", "owner"),
    ...(createdAtMs === undefined ? {} : { createdAtMs }),
  });

  it("open the approved copy for the owner's phones, with its newer copy as an update", () => {
    expect(rows(appGroups([owned(B, false, 2), owned(A, true, 1)]))).toEqual([
      ["events/signup", A, true, B],
    ]);
    expect(
      rows(
        appGroups([
          version(D, true, "events/signup", "workspace"),
          owned(A, true, 1),
          owned(C, false, 3),
          owned(B, false, 2),
        ]),
      ),
    ).toEqual([["events/signup", A, true, C]]);
    expect(rows(appGroups([owned(A, true), owned(B, false)]))).toEqual([
      ["events/signup", A, true, B],
    ]);
    // An unapproved copy older than the approved one is no update.
    expect(rows(appGroups([owned(A, true, 2), owned(B, false, 1)]))).toEqual([
      ["events/signup", A, true],
    ]);
    expect(rows(appGroups([owned(A, true, 1)]))).toEqual([["events/signup", A, true]]);
    expect(rows(appGroups([owned(B, false, 2)]))).toEqual([["events/signup", B, false]]);
  });

  it("show one row per root folder, the copy for the owner's phones over its published ones", () => {
    expect(
      rows(
        appGroups([
          version(A, true, "events/signup", "workspace"),
          version(E, true),
          version(B, false, "events/signup", "owner"),
          version(C, true, "trip"),
        ]),
      ),
    ).toEqual([
      ["events/signup", B, true],
      ["trip", C, true],
    ]);
  });

  it("show the workspace copy over a link copy when no copy is for the owner's phones", () => {
    expect(
      rows(appGroups([version(A, true), version(B, false, "events/signup", "workspace")])),
    ).toEqual([["events/signup", B, true]]);
    expect(rows(appGroups([version(A), version(B)]))).toEqual([["events/signup", A, false]]);
  });

  it("give an app the owner's computer couldn't send a row of its own only when no app row shares its folder", () => {
    const groups = appGroups([
      owned(A, true, 1),
      version(B, true, "trip", "workspace"),
      memberVersion(C, "current", true),
    ]);
    expect(unsentOnly(groups, ["events/signup", "trip", "app", "notes"])).toEqual(["app", "notes"]);
    expect(unsentOnly(appGroups([]), ["notes"])).toEqual(["notes"]);
  });

  it("give Try again the app's own row, or for the owner's replaced app the row Home shows", () => {
    const apps = [owned(B, true, 2), owned(C, false, 3), version(E, true, "trip", "workspace")];
    expect(currentApp(apps, owned(C, false))?.publicationId).toBe(C);
    expect(currentApp(apps, owned(A, true))?.publicationId).toBe(B);
    expect(currentApp([owned(C, false, 3)], owned(A, true))?.publicationId).toBe(C);
    expect(currentApp(apps, version(D, true, "trip", "workspace"))).toBeNull();
    expect(currentApp(apps, { ...owned(D, true), appRoot: "trip" })).toBeNull();
    expect(currentApp(apps, { ...owned(D, true), appRoot: "gone" })).toBeNull();
  });

  it("move a gone review to the owner's newest waiting version, else the version Home opens, else nowhere", () => {
    expect(replacingReview([owned(B, true, 2), owned(C, false, 3)], owned(A, false))).toBe(C);
    expect(replacingReview([owned(B, true, 2)], owned(A, false))).toBe(B);
    expect(replacingReview([owned(C, false, 3)], owned(A, true))).toBe(C);
    expect(replacingReview([version(B, true)], version(A, true))).toBeNull();
    expect(replacingReview([version(B, true)], owned(A, true))).toBeNull();
    expect(replacingReview([], owned(A, true))).toBeNull();
  });

  it("keep Member apps apart, even at the same folder", () => {
    expect(rows(appGroups([memberVersion(D), memberVersion(E, "current", true)]))).toEqual([
      [`member:${D}`, D, false],
      [`member:${E}`, E, true],
    ]);
  });
});
