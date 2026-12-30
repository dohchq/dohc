import { describe, expect, it } from "vitest";
import { canvasFolder, inkPath, marker } from "@dohc/workspace-contracts/canvas";
import { canvasNames, folderName } from "../canvas/connected/model";
import { isLifecycleManagedPath, buildTargetPath } from "../server/fileWrites";
import { A, B, version } from "../server/testApps";
import type { WorkspaceFile } from "../server/workspaceReads";
import {
  appGroups,
  FILES_SHOWN,
  homeItems,
  keepHomeItems,
  nameHomeTree,
  NO_HOME_ITEMS,
  prepareHomeTree,
  flattenHomeTree,
  type HomeRow,
  type HomeTree,
  type FirstFiles,
  withUnsent,
  type HomeInput,
} from "./homeModel";

function homeRows(
  files: readonly WorkspaceFile[],
  expanded: ReadonlySet<string>,
  options?: {
    readonly showAllOthers?: boolean;
    readonly documentCollections?: ReadonlySet<string>;
    readonly names?: ReadonlyMap<string, string>;
  },
): { pages: HomeRow[]; sketches: FirstFiles; others: FirstFiles } {
  return flattenHomeTree(
    nameHomeTree(prepareHomeTree(files, options?.documentCollections), options?.names),
    expanded,
    options?.showAllOthers,
  );
}

const file = (path: string): WorkspaceFile => ({
  path,
  objectId: `object:${path}`,
  page: path.endsWith(".md"),
});
const names = (rows: readonly { name: string; depth?: number }[]) =>
  rows.map((row) => `${"  ".repeat(row.depth ?? 0)}${row.name}`);

describe("Home's rows", () => {
  it("keeps the canvas drawing out of both sketch lists and file actions", () => {
    const id = crypto.randomUUID();
    const folder = canvasFolder(id);
    const path = inkPath(folder);
    const other = folder + "/Route.excalidraw";
    const files = [marker(id), path, other].map(file);
    const rows = homeRows(files, new Set());
    expect(rows.sketches.shown.map((row) => row.path)).toEqual([other]);
    expect(
      flattenHomeTree(prepareHomeTree(files), new Set(), false, true).sketches.shown.map(
        (row) => row.path,
      ),
    ).toEqual([other]);
    expect(isLifecycleManagedPath(path)).toBe(false);
    expect(buildTargetPath(folder, "Drawing-" + id, ".excalidraw").ok).toBe(false);
  });

  it("names a canvas's folder by its title, sorts it there and still opens it by path", () => {
    const id = crypto.randomUUID();
    const folder = canvasFolder(id);
    const titles = canvasNames({
      canvases: [{ id, status: "locked", title: "Porto trip" }],
      deleted: [],
    });
    const listed = [
      folder + "/days.md",
      folder + "/stays/porto.md",
      folder + "/Route.excalidraw",
      folder + "/map.png",
      "zoo/notes.md",
      "archive/old.md",
    ].map(file);
    const rows = homeRows(listed, new Set([folder]), { names: titles });
    expect(names(rows.pages)).toEqual(["archive", "Porto trip", "  stays", "  days", "zoo"]);
    expect(rows.pages.find((row) => row.name === "Porto trip")?.path).toBe(folder);
    expect(rows.sketches.shown).toMatchObject([
      { path: folder + "/Route.excalidraw", folder: "Porto trip" },
    ]);
    expect(rows.others.shown).toMatchObject([{ path: folder + "/map.png", folder: "Porto trip" }]);
    expect(
      flattenHomeTree(nameHomeTree(prepareHomeTree(listed), titles), new Set(), false, true)
        .sketches.shown,
    ).toMatchObject([{ folder: "Porto trip" }]);
    expect(folderName(folder + "/stays", titles)).toBe("Porto trip/stays");
  });

  it("calls a canvas's folder Canvas until its title is read", () => {
    const folder = canvasFolder(crypto.randomUUID());
    expect(folderName(folder + "/stays", new Map())).toBe("Canvas/stays");
    expect(names(homeRows([file(folder + "/days.md")], new Set()).pages)).toEqual(["Canvas"]);
    expect(folderName("canvas-notes")).toBe("canvas-notes");
    expect(folderName("trip/stays")).toBe("trip/stays");
    expect(folderName("")).toBe("");
  });

  it("reorders just the root as titles arrive, change or disappear, keeping expanded pages", () => {
    const id = crypto.randomUUID();
    const folder = canvasFolder(id);
    const nested = folder + "/notes";
    const sorted = prepareHomeTree([
      file("Trip 10/plain.md"),
      file(nested + "/days.md"),
      file(nested + "/route.excalidraw"),
      file(nested + "/map.png"),
    ]);
    const treeForNames = (titles?: ReadonlyMap<string, string>) => nameHomeTree(sorted, titles);
    const expanded = new Set([folder, nested]);
    const before = flattenHomeTree(treeForNames(), expanded);
    const locked = canvasNames({
      canvases: [{ id, status: "locked", title: "Trip 12" }],
      deleted: [],
    });
    const after = flattenHomeTree(treeForNames(locked), expanded);
    expect(names(after.pages)).toEqual(["Trip 10", "Trip 12", "  notes", "    days"]);
    expect(after.pages[0]).toBe(before.pages[3]);
    expect(after.pages[2]).toBe(before.pages[1]);
    expect(after.pages[3]).toBe(before.pages[2]);
    expect(after.sketches.shown).toMatchObject([{ folder: "Trip 12/notes" }]);
    expect(after.others.shown).toMatchObject([{ folder: "Trip 12/notes" }]);
    const deleted = canvasNames({
      canvases: [],
      deleted: [{ id, status: "deleted", title: "Trip 2" }],
    });
    expect(names(flattenHomeTree(treeForNames(deleted), new Set()).pages)).toEqual([
      "Trip 2",
      "Trip 10",
    ]);
    expect(flattenHomeTree(treeForNames(new Map()), expanded)).toEqual(before);
    expect(names(before.pages)).toEqual(["Canvas", "  notes", "    days", "Trip 10"]);
  });

  it("keeps the tree for unrelated titles and breaks equal title ties by folder path", () => {
    const a = canvasFolder("10000000-0000-4000-8000-000000000000");
    const b = canvasFolder("20000000-0000-4000-8000-000000000000");
    const titles = new Map([
      [a, "Trip 2"],
      [b, "trip 02"],
    ]);
    const unrelated = prepareHomeTree([file("work/page.md"), file("work/map.png")]);
    expect(nameHomeTree(unrelated, titles)).toBe(unrelated);
    const related = prepareHomeTree([file(b + "/a.md"), file(a + "/b.md")]);
    expect(
      flattenHomeTree(nameHomeTree(related, titles), new Set()).pages.map((row) => row.path),
    ).toEqual([a, b]);
  });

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

describe("Home's rows after a file changes", () => {
  it("are those of a full sort, with every unchanged row's object kept", () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    const pick = (from: readonly string[]) => from[random(from.length)]!;
    const canvas = canvasFolder("10000000-0000-4000-8000-000000000000");
    const titles = new Map([[canvas, "Trip 5"]]);
    // Names and folders that collate as equal, or by number.
    const folders = [
      "",
      "Trip 10/",
      "trip 2/",
      "Trip 02/",
      "Trip 2/Stays/",
      "tasks/",
      canvas + "/",
    ];
    const stems = [
      "Note",
      "note",
      "NOTE",
      "Résumé",
      "resume",
      "a-b",
      "a b",
      "日本",
      "10",
      "2",
      "02",
    ];
    const kinds = [".md", ".md", ".md", ".markdown", ".excalidraw", ".png"];
    const path = () => {
      const number = random(3) ? "" : " " + random(12);
      return pick(folders) + pick(stems) + number + pick(kinds);
    };
    const files = new Map<string, WorkspaceFile>();
    const put = (at: string, objectId: string) =>
      files.set(at, { path: at, objectId, page: /\.(md|markdown)$/.test(at) });
    let tree: HomeTree | null = null;
    let shown: readonly HomeRow[] = [];
    for (let step = 0; step < 150; step += 1) {
      for (let edits = random(20) ? 1 + random(3) : 40; edits > 0; edits -= 1) {
        const at = path();
        const before = files.get(at);
        if (!before || random(5) === 0) put(at, `object:${step}:${edits}`);
        else {
          files.delete(at);
          if (random(2)) put(path(), before.objectId);
        }
      }
      // A Collection can start or stop owning files already listed.
      if (random(10) === 0 && !files.delete("trip 2/dataset.json"))
        put("trip 2/dataset.json", "data");
      const owners = random(4) ? undefined : new Set(["tasks"]);
      const listed = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
      const next: HomeTree = prepareHomeTree(listed, owners, tree);
      expect(next).toEqual(prepareHomeTree(listed, owners));
      expect(prepareHomeTree([...listed], owners, next)).toBe(next);
      const named = flattenHomeTree(
        nameHomeTree(next, titles),
        new Set(folders.flatMap((folder) => [folder.slice(0, -1), "Trip 2"])),
        true,
        true,
      );
      const rows = [...named.pages, ...named.sketches.shown, ...named.others.shown];
      const last = new Map(shown.map((row) => [row.key, row]));
      const remade = rows.filter((row) => {
        const was = last.get(row.key);
        // A canvas title makes its folder's own rows again.
        if (!was || row.path === canvas || ("folder" in row && row.folder === "Trip 5"))
          return false;
        if ("objectId" in row && "objectId" in was && row.objectId !== was.objectId) return false;
        return row !== was;
      });
      expect(remade).toEqual([]);
      tree = next;
      shown = rows;
    }
  });
});

describe("Home's apps", () => {
  const C = "c".repeat(64);
  const D = "d".repeat(64);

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
          version(D, true, "events/signup", "link"),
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
});

describe("Home's list", () => {
  const files = [
    file("trip/days.md"),
    file("notes.md"),
    file("plan.excalidraw"),
    ...Array.from({ length: FILES_SHOWN + 2 }, (_, index) => file(`photo ${index}.jpg`)),
  ];
  const rows = homeRows(files, new Set());
  const input: HomeInput = {
    collapsed: new Set(),
    pendingCaptures: [],
    refusedCaptures: [],
    apps: appGroups([version(A, true)]),
    unsentKeys: ["notes/app"],
    appsFailed: false,
    rows,
    filesFailed: false,
    canCreateSketch: true,
    creatingSketch: false,
    canEditFiles: true,
    deletingPath: null,
    collections: [{ datasetId: "ds-1", name: "Guests" }],
    documentCollections: [{ path: "recipes", name: "Recipes" }],
  };

  it("expands sketches in the same order without including dataset files", () => {
    const sketches = Array.from({ length: FILES_SHOWN + 1 }, (_, i) =>
      file("sketch " + i + ".excalidraw"),
    );
    const tree = prepareHomeTree(
      [...sketches].reverse().concat([file("db/dataset.json"), file("db/hidden.excalidraw")]),
    );
    expect(flattenHomeTree(tree, new Set()).sketches.shown).toHaveLength(FILES_SHOWN);
    expect(
      flattenHomeTree(tree, new Set(), false, true).sketches.shown.map((row) => row.path),
    ).toEqual(sketches.map((row) => row.path));
  });
  it("keeps a row's object until it, its actions or its delete change", () => {
    const kept = keepHomeItems(NO_HOME_ITEMS, homeItems(input));
    const again = { ...input, rows: homeRows([...files], new Set()) };
    expect(keepHomeItems(kept, homeItems(again))).toBe(kept);
    const changed = (next: Partial<HomeInput>) =>
      keepHomeItems(kept, homeItems({ ...input, ...next }))
        .items.filter((item) => !kept.items.includes(item))
        .map((item) => item.key);
    expect(changed({ deletingPath: "notes.md" })).toEqual(["pages:page:notes.md"]);
    expect(changed({ canEditFiles: false })).toEqual([
      "pages:page:notes.md",
      "sketches:sketch:plan.excalidraw",
    ]);
    const replaced = files.map((each) =>
      each.path === "notes.md" ? { ...each, objectId: "new" } : each,
    );
    expect(changed({ rows: homeRows(replaced, new Set()) })).toEqual(["pages:page:notes.md"]);
  });
  it("offers Rename and Delete only on rows it may manage, and marks the row being deleted", () => {
    const items = homeItems({ ...input, deletingPath: "notes.md" });
    const notes = items.find((item) => item.key === "pages:page:notes.md");
    expect(notes).toMatchObject({ actions: true, busy: true });
    const sketch = items.find((item) => item.key === "sketches:sketch:plan.excalidraw");
    expect(sketch).toMatchObject({ actions: true, busy: false });
    const photo = items.find((item) => item.key === "other:other:photo 0.jpg");
    expect(photo).toMatchObject({ actions: false });
    expect(
      homeItems({ ...input, canEditFiles: false }).some(
        (item) => "actions" in item && item.actions,
      ),
    ).toBe(false);
  });
});

it("lists a Collection the server no longer does while the phone holds an unsent change to it", () => {
  const change = (datasetId: string, list: string) =>
    ({ change: { request: { datasetId }, names: { list } } }) as unknown as Parameters<
      typeof withUnsent
    >[1][number];
  const listed = [{ datasetId: "ds-1", name: "Guests" }];
  expect(withUnsent(listed, [change("ds-1", "Guests, before")])).toBe(listed);
  expect(withUnsent(listed, [change("ds-2", "Costs"), change("ds-2", "Costs")])).toEqual([
    ...listed,
    { datasetId: "ds-2", name: "Costs" },
  ]);
});
