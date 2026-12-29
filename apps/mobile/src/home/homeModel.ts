import { isLifecycleManagedPath } from "../server/fileWrites";
import { isCanvasFile } from "@dohc/workspace-contracts/canvas";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { folderName } from "../canvas/connected/model";
import type { KeptChange } from "../collections/keptChanges";
import { sameFields } from "../sameFields";
import type { QueuedCapture } from "../server/captureQueue";
import type { PhoneApp } from "../server/phoneApps";
import { views, type WorkspaceData } from "../server/workspaceData";
import type { WorkspaceFile } from "../server/workspaceReads";

export type HomeRow =
  | {
      readonly kind: "folder";
      readonly key: string;
      readonly path: string;
      readonly name: string;
      readonly depth: number;
      readonly open: boolean;
    }
  | {
      readonly kind: "page";
      readonly key: string;
      readonly path: string;
      readonly objectId: string;
      readonly name: string;
      readonly depth: number;
    }
  | {
      readonly kind: "sketch";
      readonly key: string;
      readonly path: string;
      readonly objectId: string;
      readonly name: string;
      readonly folder: string;
    }
  | {
      readonly kind: "other";
      readonly key: string;
      readonly path: string;
      readonly objectId: string;
      readonly name: string;
      readonly folder: string;
    };

/** The first FILES_SHOWN of a kind by name, and how many there are in all. */
export interface FirstFiles {
  readonly shown: HomeRow[];
  readonly count: number;
}

export const FILES_SHOWN = 20;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirname = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** A page's name: its file's, without the extension. */
export const pageTitle = (path: string) => basename(path).replace(/\.(md|markdown)$/i, "");

type Folder = {
  readonly path: string;
  readonly folders: Map<string, Folder>;
  readonly pages: WorkspaceFile[];
};

type FolderRow = Extract<HomeRow, { kind: "folder" }>;
type PageRow = Extract<HomeRow, { kind: "page" }>;
type FileRow = Extract<HomeRow, { kind: "sketch" | "other" }>;

/** A folder with its rows built once, so a folder toggle hands the same row objects back to Home's memoized rows. */
type SortedFolder = {
  readonly path: string;
  readonly closed: FolderRow;
  readonly opened: FolderRow;
  readonly folders: readonly SortedFolder[];
  readonly pages: readonly PageRow[];
};

export interface HomeTree {
  readonly root: SortedFolder;
  readonly sketchesSorted: readonly FileRow[];
  readonly othersSorted: readonly FileRow[];
}

type Named = { readonly path: string; readonly name: string };

/** By name, as people count and spell. Names that read the same go by path, so the order never depends on the listing's. */
const byName = (a: Named, b: Named) =>
  collator.compare(a.name, b.name) ||
  collator.compare(a.path, b.path) ||
  (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * A row for each source, sorted. A row's place depends only on its path, so those `previous` had stay in its order and
 * only new ones are compared: Intl.Collator is slow in Hermes. When nothing changed, it returns `previous` itself.
 */
function sortedFrom<S extends { readonly path: string }, R extends { readonly path: string }>(
  sources: readonly S[],
  previous: readonly R[] | undefined,
  toRow: (source: S, before?: R) => R,
  compare: (a: R, b: R) => number,
): readonly R[] {
  if (previous && previous.length + sources.length === 0) return previous;
  if (!previous?.length) return sources.map((source) => toRow(source)).sort(compare);
  const added = new Map<string, S>();
  for (const source of sources) added.set(source.path, source);
  let same = sources.length === previous.length;
  const kept: R[] = [];
  for (const before of previous) {
    const source = added.get(before.path);
    if (!source) continue;
    added.delete(before.path);
    const row = toRow(source, before);
    if (row !== before) same = false;
    kept.push(row);
  }
  if (added.size === 0) return same ? previous : kept;
  const rows: R[] = [];
  let next = 0;
  for (const row of Array.from(added.values(), (source) => toRow(source)).sort(compare)) {
    let low = next;
    let high = kept.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(kept[middle]!, row) < 0) low = middle + 1;
      else high = middle;
    }
    while (next < low) rows.push(kept[next++]!);
    rows.push(row);
  }
  while (next < kept.length) rows.push(kept[next++]!);
  return rows;
}

const newest = (apps: readonly PhoneApp[]) =>
  apps.reduce<PhoneApp | null>(
    (best, app) => (!best || (app.createdAtMs ?? 0) >= (best.createdAtMs ?? 0) ? app : best),
    null,
  );

/**
 * Home's apps, one row for each root folder: its approved copy for the owner's phones, with `update` its newer copy
 * that waits for a review. With none approved, the row is its copy for the owner's phones, else its link copy.
 * `approvedBefore` says whether any of its copies was approved.
 */
export function appGroups(apps: readonly PhoneApp[]) {
  const groups = new Map<string, PhoneApp[]>();
  for (const app of apps) groups.set(app.appRoot, [...(groups.get(app.appRoot) ?? []), app]);
  return [...groups].map(([key, all]) => {
    const owned = all.filter((app) => app.audience === "owner");
    const approved = newest(owned.filter((app) => app.approved));
    const update = approved
      ? newest(
          owned.filter(
            (app) => !app.approved && (app.createdAtMs ?? 0) >= (approved.createdAtMs ?? 0),
          ),
        )
      : null;
    return {
      key,
      app: approved ?? owned[0] ?? all[0]!,
      update,
      approvedBefore: all.some((app) => app.approved),
    };
  });
}

export const unsentOnly = (groups: ReturnType<typeof appGroups>, unsent: readonly string[]) =>
  unsent.filter((root) => !groups.some((group) => group.key === root));

type Listed = Pick<PhoneApp, "publicationId" | "appRoot" | "audience">;

const ownerGroup = (apps: readonly PhoneApp[], app: Listed) => {
  const group =
    app.audience === "owner" ? appGroups(apps).find((entry) => entry.key === app.appRoot) : null;
  return group?.app.audience === "owner" ? group : null;
};

export const currentApp = (apps: readonly PhoneApp[], app: Listed) =>
  apps.find((entry) => entry.publicationId === app.publicationId) ??
  ownerGroup(apps, app)?.app ??
  null;

export const replacingReview = (apps: readonly PhoneApp[], app: Listed) => {
  const group = ownerGroup(apps, app);
  return group ? (group.update ?? group.app).publicationId : null;
};

export function revealedPages(rows: readonly HomeRow[], passed: Set<string>): string[] {
  const fresh = rows.flatMap((row) =>
    row.kind === "page" && !passed.has(row.path) ? [row.path] : [],
  );
  for (const path of fresh) passed.add(path);
  return fresh;
}

function sortFolder(
  name: string,
  folder: Folder,
  depth: number,
  previous?: SortedFolder,
): SortedFolder {
  const closed: FolderRow = previous?.closed ?? {
    kind: "folder",
    key: `folder:${folder.path}`,
    path: folder.path,
    name,
    depth,
    open: false,
  };
  const folders = sortedFrom(
    [...folder.folders.values()],
    previous?.folders,
    (child, before) => sortFolder(basename(child.path), child, depth + 1, before),
    (a, b) => byName(a.closed, b.closed),
  );
  const pages = sortedFrom(
    folder.pages,
    previous?.pages,
    (page, before): PageRow =>
      before?.objectId === page.objectId
        ? before
        : {
            kind: "page",
            key: `page:${page.path}`,
            path: page.path,
            objectId: page.objectId,
            name: pageTitle(page.path),
            depth: depth + 1,
          },
    byName,
  );
  if (previous && folders === previous.folders && pages === previous.pages) return previous;
  return {
    path: folder.path,
    closed,
    opened: previous?.opened ?? { ...closed, open: true },
    folders,
    pages,
  };
}

/**
 * Whether a file belongs to the Collection around it and shows only through it: a Data Collection's files (any file
 * under a folder holding dataset.json), and a Document Collection's collection.yaml and Markdown records.
 */
export function ownedByCollection(
  files: readonly WorkspaceFile[],
  documentCollections?: ReadonlySet<string>,
): (file: WorkspaceFile) => boolean {
  const owners = new Set<string>();
  for (const file of files) {
    if (basename(file.path) === "dataset.json") owners.add(dirname(file.path));
  }
  const ownedByDataset = (path: string) => {
    if (owners.size === 0) return false;
    if (owners.has(path)) return true;
    let slash = path.indexOf("/");
    while (slash !== -1) {
      if (owners.has(path.slice(0, slash))) return true;
      slash = path.indexOf("/", slash + 1);
    }
    return false;
  };
  return (file) => {
    if (ownedByDataset(file.path)) return true;
    if (!documentCollections?.size || !documentCollections.has(dirname(file.path))) return false;
    const name = basename(file.path);
    return name === "collection.yaml" || (/\.md$/i.test(name) && !name.startsWith("."));
  };
}

/** An unrelated canvas update can keep the whole tree, including any expanded rows. */
function relabel<T>(rows: readonly T[], label: (row: T) => T): T[] | undefined {
  let changed: T[] | undefined;
  rows.forEach((row, index) => {
    const next = label(row);
    if (next === row) return;
    changed ??= rows.slice();
    changed[index] = next;
  });
  return changed;
}

/**
 * Sorts the files once per listing, reusing the order and rows of `previous`, the same workspace's last tree, which it
 * returns when nothing shown changed. `nameHomeTree` then adds the canvas titles, which arrive separately.
 */
export function prepareHomeTree(
  files: readonly WorkspaceFile[],
  documentCollections?: ReadonlySet<string>,
  previous?: HomeTree | null,
): HomeTree {
  const owned = ownedByCollection(files, documentCollections);
  const root: Folder = { path: "", folders: new Map(), pages: [] };
  const sketches: WorkspaceFile[] = [];
  const others: WorkspaceFile[] = [];
  for (const file of files) {
    if (isCanvasFile(file.path) || owned(file)) continue;
    if (!file.page) {
      (fileKindForPath(file.path).displayKind === "drawing" ? sketches : others).push(file);
      continue;
    }
    let folder = root;
    const segments = file.path.split("/");
    for (let index = 0; index < segments.length - 1; index += 1) {
      const name = segments[index]!;
      let next = folder.folders.get(name);
      if (!next) {
        next = { path: segments.slice(0, index + 1).join("/"), folders: new Map(), pages: [] };
        folder.folders.set(name, next);
      }
      folder = next;
    }
    folder.pages.push(file);
  }
  const fileRows = (
    kind: "sketch" | "other",
    list: readonly WorkspaceFile[],
    before?: readonly FileRow[],
  ) =>
    sortedFrom(
      list,
      before,
      (file, row): FileRow =>
        row?.objectId === file.objectId
          ? row
          : {
              kind,
              key: `${kind}:${file.path}`,
              path: file.path,
              objectId: file.objectId,
              name: basename(file.path),
              folder: dirname(file.path),
            },
      byName,
    );
  const tree: HomeTree = {
    root: sortFolder("", root, -1, previous?.root),
    sketchesSorted: fileRows("sketch", sketches, previous?.sketchesSorted),
    othersSorted: fileRows("other", others, previous?.othersSorted),
  };
  return previous &&
    tree.root === previous.root &&
    tree.sketchesSorted === previous.sketchesSorted &&
    tree.othersSorted === previous.othersSorted
    ? previous
    : tree;
}

/** `tree` with canvas folders under their titles, which can only reorder root folders. */
export function nameHomeTree(tree: HomeTree, names?: ReadonlyMap<string, string>): HomeTree {
  const folders = relabel(tree.root.folders, (child) => {
    const name = folderName(child.path, names);
    if (name === child.closed.name) return child;
    return { ...child, closed: { ...child.closed, name }, opened: { ...child.opened, name } };
  });
  folders?.sort((a, b) => byName(a.closed, b.closed));
  const label = (row: FileRow) => {
    const folder = folderName(row.folder, names);
    return folder === row.folder ? row : { ...row, folder };
  };
  const sketchesSorted = relabel(tree.sketchesSorted, label);
  const othersSorted = relabel(tree.othersSorted, label);
  if (!folders && !sketchesSorted && !othersSorted) return tree;
  return {
    root: folders ? { ...tree.root, folders } : tree.root,
    sketchesSorted: sketchesSorted ?? tree.sketchesSorted,
    othersSorted: othersSorted ?? tree.othersSorted,
  };
}

/** Flattens visible rows from a pre-sorted `HomeTree` for the current `expanded` folders and `showAllOthers`. */
export function flattenHomeTree(
  tree: HomeTree,
  expanded: ReadonlySet<string>,
  showAllOthers = false,
  showAllSketches = false,
): { pages: HomeRow[]; sketches: FirstFiles; others: FirstFiles } {
  const pages: HomeRow[] = [];
  const walk = (folder: SortedFolder) => {
    for (const child of folder.folders) {
      const open = expanded.has(child.path);
      pages.push(open ? child.opened : child.closed);
      if (open) walk(child);
    }
    for (const page of folder.pages) pages.push(page);
  };
  walk(tree.root);
  const visible = (rows: readonly HomeRow[], all: boolean): FirstFiles => ({
    shown: all ? [...rows] : rows.slice(0, FILES_SHOWN),
    count: rows.length,
  });
  return {
    pages,
    sketches: visible(tree.sketchesSorted, showAllSketches),
    others: visible(tree.othersSorted, showAllOthers),
  };
}

/** A section of Home's list, which a person can fold away. */
export type HomeSection = "apps" | "pages" | "sketches" | "collections" | "other";

/** One row of Home's list, in order, so only the rows on screen draw. */
export type HomeItem =
  | {
      readonly kind: "captures";
      readonly key: string;
      readonly count: number;
      readonly sending: boolean;
    }
  | { readonly kind: "refused"; readonly key: string; readonly capture: QueuedCapture }
  | {
      readonly kind: "section";
      readonly key: string;
      readonly section: HomeSection;
      readonly collapsed: boolean;
      readonly first: boolean;
    }
  | { readonly kind: "hold"; readonly key: string }
  | { readonly kind: "retry"; readonly key: string; readonly section: "apps" | "pages" }
  | { readonly kind: "empty"; readonly key: string; readonly section: "apps" | "pages" }
  | {
      readonly kind: "app";
      readonly key: string;
      readonly app: PhoneApp;
      readonly update: PhoneApp | null;
      readonly approvedBefore: boolean;
      readonly unsent: boolean;
    }
  | { readonly kind: "unsent"; readonly key: string; readonly appRoot: string }
  | {
      readonly kind: "file";
      readonly key: string;
      readonly row: HomeRow;
      /** It offers Rename and Delete. */
      readonly actions: boolean;
      /** Its delete is under way. */
      readonly busy: boolean;
    }
  | {
      readonly kind: "showAll";
      readonly key: string;
      readonly section: "sketches" | "other";
      readonly count: number;
    }
  | { readonly kind: "newSketch"; readonly key: string; readonly creating: boolean }
  | {
      readonly kind: "collection";
      readonly key: string;
      readonly name: string;
      /** A transactional Collection's dataset, or null for a document Collection. */
      readonly datasetId: string | null;
      readonly path: string | null;
    };

type ListedCollection = { readonly datasetId: string; readonly name: string };

/**
 * The server's Collections, then those it no longer lists that hold a change the phone hasn't saved, as after someone
 * archived one, so the change can still be copied or discarded.
 */
export function withUnsent(
  listed: readonly ListedCollection[],
  unsent: readonly Pick<KeptChange, "change">[],
): readonly ListedCollection[] {
  const names = new Map(listed.map((each) => [each.datasetId, each.name]));
  for (const { change } of unsent)
    if (!names.has(change.request.datasetId))
      names.set(change.request.datasetId, change.names.list);
  return names.size === listed.length
    ? listed
    : [...names].map(([datasetId, name]) => ({ datasetId, name }));
}

/** What Home shows, as read, from which `homeItems` makes its rows. */
export interface HomeInput {
  readonly collapsed: ReadonlySet<string>;
  readonly pendingCaptures: readonly QueuedCapture[];
  readonly refusedCaptures: readonly QueuedCapture[];
  /** The apps, grouped as Home shows them, or null before the first read. */
  readonly apps: ReturnType<typeof appGroups> | null;
  readonly unsentKeys: readonly string[];
  readonly appsFailed: boolean;
  /** The files' rows, or null before the first read. */
  readonly rows: ReturnType<typeof flattenHomeTree> | null;
  readonly filesFailed: boolean;
  readonly canCreateSketch: boolean;
  readonly creatingSketch: boolean;
  readonly canEditFiles: boolean;
  readonly deletingPath: string | null;
  readonly collections: readonly { readonly datasetId: string; readonly name: string }[];
  readonly documentCollections: readonly { readonly path: string; readonly name: string }[];
}

/**
 * Home's rows in the desktop Home's order: captures waiting or refused, then apps, pages, sketches, Collections and
 * other files, each under its header unless folded away.
 */
export function homeItems(input: HomeInput): HomeItem[] {
  const items: HomeItem[] = [];
  const { collapsed, rows } = input;
  const section = (id: HomeSection, first = false) =>
    items.push({
      kind: "section",
      key: `section:${id}`,
      section: id,
      collapsed: collapsed.has(id),
      first,
    });
  const file = (id: HomeSection, row: HomeRow, actions: boolean) =>
    items.push({
      kind: "file",
      key: `${id}:${row.key}`,
      row,
      actions: actions && input.canEditFiles && isLifecycleManagedPath(row.path),
      busy: input.deletingPath === row.path,
    });

  if (input.pendingCaptures.length > 0)
    items.push({
      kind: "captures",
      key: "captures",
      count: input.pendingCaptures.length,
      sending: input.pendingCaptures.some((capture) => capture.stage === "sending"),
    });
  for (const capture of input.refusedCaptures)
    items.push({ kind: "refused", key: `refused:${capture.requestId}`, capture });

  section("apps", true);
  if (!collapsed.has("apps")) {
    const unsent = input.apps ? unsentOnly(input.apps, input.unsentKeys) : [];
    if (!input.apps)
      items.push(
        input.appsFailed
          ? { kind: "retry", key: "apps:retry", section: "apps" }
          : { kind: "hold", key: "apps:hold" },
      );
    else if (input.apps.length + unsent.length === 0)
      items.push({ kind: "empty", key: "apps:empty", section: "apps" });
    else {
      for (const { key, app, update, approvedBefore } of input.apps)
        items.push({
          kind: "app",
          key: `app:${key}`,
          app,
          update,
          approvedBefore,
          unsent: input.unsentKeys.includes(key),
        });
      for (const appRoot of unsent)
        items.push({ kind: "unsent", key: `unsent:${appRoot}`, appRoot });
    }
  }

  section("pages");
  if (!collapsed.has("pages")) {
    if (!rows)
      items.push(
        input.filesFailed
          ? { kind: "retry", key: "pages:retry", section: "pages" }
          : { kind: "hold", key: "pages:hold" },
      );
    else if (rows.pages.length === 0)
      items.push({ kind: "empty", key: "pages:empty", section: "pages" });
    else for (const row of rows.pages) file("pages", row, row.kind === "page");
  }

  if (input.canCreateSketch || (rows?.sketches.count ?? 0) > 0) {
    section("sketches");
    if (!collapsed.has("sketches")) {
      for (const row of rows?.sketches.shown ?? []) file("sketches", row, true);
      if (rows && rows.sketches.count > rows.sketches.shown.length)
        items.push({
          kind: "showAll",
          key: "sketches:all",
          section: "sketches",
          count: rows.sketches.count,
        });
      if (input.canCreateSketch)
        items.push({ kind: "newSketch", key: "sketches:new", creating: input.creatingSketch });
    }
  }

  if (input.collections.length || input.documentCollections.length) section("collections");
  if (!collapsed.has("collections")) {
    for (const { datasetId, name } of input.collections)
      items.push({
        kind: "collection",
        key: `collection:${datasetId}`,
        name,
        datasetId,
        path: null,
      });
    for (const { path, name } of input.documentCollections)
      items.push({ kind: "collection", key: `doc:${path}`, name, datasetId: null, path });
  }

  const others = rows?.others;
  if (others?.count) {
    section("other");
    if (!collapsed.has("other")) {
      for (const row of others.shown) file("other", row, false);
      if (others.count > others.shown.length)
        items.push({ kind: "showAll", key: "other:all", section: "other", count: others.count });
    }
  }
  return items;
}

/** Home's rows, and each by its key, for the next `keepHomeItems`. */
export interface KeptHomeItems {
  readonly items: readonly HomeItem[];
  readonly byKey: ReadonlyMap<string, HomeItem>;
}

export const NO_HOME_ITEMS: KeptHomeItems = { items: [], byKey: new Map() };

/**
 * The rows that read the same as before keep their object, by key, so the list draws only the rows that changed. When
 * every row is kept in the same order, it returns `previous` itself.
 */
export function keepHomeItems(previous: KeptHomeItems, next: readonly HomeItem[]): KeptHomeItems {
  const byKey = new Map<string, HomeItem>();
  const items = next.map((item) => {
    const before = previous.byKey.get(item.key);
    const kept = before && sameItem(before, item) ? before : item;
    byKey.set(item.key, kept);
    return kept;
  });
  const same =
    items.length === previous.items.length &&
    items.every((item, index) => item === previous.items[index]);
  return same ? previous : { items, byKey };
}

// Home can hold thousands of file rows, so theirs are compared field by field only when the HomeRow was made again, as
// a canvas title does. Both items have the same key.
const sameItem = (before: HomeItem, item: HomeItem) =>
  before.kind === "file" && item.kind === "file"
    ? before.actions === item.actions &&
      before.busy === item.busy &&
      (before.row === item.row || sameFields(before.row, item.row))
    : sameFields(before, item);

/**
 * The check of the Collections list that Home and a Collection's chat chip make as they show, as no change feed reports
 * a rename: it reads the list again unless the server gave it in the last `views.collections.readsAgainMs`. It never
 * reads over a read on its way, which would drop that read's answer, nor after a failed read, which the list's failure
 * notice offers to try again.
 */
export function checkCollections(data: Pick<WorkspaceData, "state" | "refresh">): void {
  const state = data.state(views.collections);
  if (state.loading || state.problem !== null) return;
  if (state.readAt !== undefined && Date.now() - state.readAt < views.collections.readsAgainMs)
    return;
  void data.refresh(views.collections);
}
