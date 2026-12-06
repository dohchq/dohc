import { fileDisplayName, fileKindForPath, HTML_FILE_KIND } from "@dohc/workspace-contracts/kinds";
import type { SitePackageInfo, WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { basenameOf, dirnameOf } from "../path";
import { tabMark, type TabMark } from "./tabGlyph";
import {
  collectionTabPath,
  parseTab,
  siteTabPath,
  transactionalCollectionTabPath,
  type CollectionsGroupBy,
} from "./workbenchState";

// The Explorer's Home: the workspace grouped by what each thing is, over the
// same listing the Files tree shows. Nothing here reads a file's contents;
// a page's name is its file name, which dohc takes from the title a person
// gave it when the page was made.

export type HomeSectionId =
  | "pinned"
  | "pages"
  | "sketches"
  | "visuals"
  | "collections"
  | "apps"
  | "other";

export type HomeGlyph = TabMark | { glyph: "folder"; open: boolean };

export type HomeRowModel = {
  // Unique across Home. The same page can be pinned and in Pages.
  key: string;
  section: HomeSectionId;
  parentKey: string;
  // 1 directly under the section heading.
  depth: number;
  label: string;
  glyph?: HomeGlyph;
  // What a click opens: a workspace path or a tab path. A Pages folder or
  // Collection group opens nothing; it folds.
  open: string | null;
  // The workspace path whose Explorer menu this row shows, its kind, and
  // whether the row is a folder-backed Home object (App, Collection, or
  // pinned folder) rather than an expandable Pages folder.
  menu: {
    path: string;
    kind: "file" | "folder";
    object?: true;
    dataCollection?: { datasetId: string; datasetPath: string; tableId: string };
  } | null;
  // Pages folders and Collection groups fold; everything else is a leaf.
  folder: boolean;
  expanded: boolean;
  groupId?: string;
  // Muted text at the end of the row, such as a sketch's or an Other file's folder.
  detail?: string;
  // Why the row cannot open, as the sentence that says what to fix. It is the
  // row's tooltip and description.
  unavailable?: string;
  // The files to fix, which the row's click and menu show in Files.
  fix?: readonly string[];
};

export type DataCollection = {
  datasetId: string;
  datasetPath: string | null;
  /** Why a Collection with no `datasetPath` can't open, and the dataset.json files to fix. */
  datasetAddressStatus?: "available" | "missing" | "ambiguous" | "unreadable";
  datasetPaths?: readonly string[];
  tableId: string;
  name: string;
  icon?: string;
  archived?: boolean;
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Folders whose contents belong to something else: a Collection's documents
// are its records, and an app's files are its source.
function ownedBy(path: string, owners: ReadonlySet<string>): boolean {
  if (owners.size === 0) return false;
  for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
    if (owners.has(path.slice(0, end))) return true;
  }
  return owners.has(path);
}

export const FILES_SHOWN = 20;

export type FirstFiles = { shown: WorkspaceFileEntry[]; count: number };

export type HomeKinds = {
  pages: WorkspaceFileEntry[];
  sketches: FirstFiles;
  visuals: FirstFiles;
  others: FirstFiles;
};

const compareByName = (a: WorkspaceFileEntry, b: WorkspaceFileEntry) =>
  collator.compare(basenameOf(a.path), basenameOf(b.path)) || collator.compare(a.path, b.path);

function keepFirst(list: FirstFiles, file: WorkspaceFileEntry): void {
  list.count += 1;
  const { shown } = list;
  if (shown.length === FILES_SHOWN && compareByName(file, shown[FILES_SHOWN - 1]!) >= 0) return;
  let at = shown.length;
  while (at > 0 && compareByName(file, shown[at - 1]!) < 0) at -= 1;
  shown.splice(at, 0, file);
  if (shown.length > FILES_SHOWN) shown.pop();
}

function inHiddenFolder(path: string): boolean {
  const slash = path.lastIndexOf("/");
  if (slash === -1) return false;
  return path
    .slice(0, slash)
    .split("/")
    .some((segment) => segment.startsWith("."));
}

const TABLE_VIEWS_PATH =
  /^collection-views\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i;

// One pass over the listing. A dataset's folder holds its dataset.json, except
// one in `unclaimed`, whose dataset.json names no Collection on this computer.
// Drawings and other files are never sorted whole: Home shows only the first few.
export function classifyFiles(
  files: readonly WorkspaceFileEntry[],
  collectionFolders: ReadonlySet<string>,
  appFolders: ReadonlySet<string>,
  unclaimed: ReadonlySet<string>,
): HomeKinds {
  const owners = new Set([...collectionFolders, ...appFolders]);
  // An app at the workspace root owns its HTML, not the workspace's pages.
  const rootApp = appFolders.has(".") || appFolders.has("");
  for (const file of files) {
    if (basenameOf(file.path) === "dataset.json" && !unclaimed.has(dirnameOf(file.path)))
      owners.add(dirnameOf(file.path));
  }
  const pages: WorkspaceFileEntry[] = [];
  const sketches: FirstFiles = { shown: [], count: 0 };
  const visuals: FirstFiles = { shown: [], count: 0 };
  const others: FirstFiles = { shown: [], count: 0 };
  for (const file of files) {
    if (ownedBy(file.path, owners) || inHiddenFolder(file.path)) continue;
    if (file.kind === "file" && TABLE_VIEWS_PATH.test(file.path)) continue;
    const kind = file.kind === "file" ? fileKindForPath(file.path).displayKind : null;
    if (kind === "markdown") pages.push(file);
    else if (kind === "drawing") keepFirst(sketches, file);
    else if (file.kind === "file" && fileKindForPath(file.path) === HTML_FILE_KIND)
      keepFirst(rootApp ? others : visuals, file);
    else keepFirst(others, file);
  }
  return { pages, sketches, visuals, others };
}

type PageFolder = { path: string; folders: Map<string, PageFolder>; pages: WorkspaceFileEntry[] };

// The folders that hold pages, nested as the person made them. A folder
// with no page anywhere under it does not appear.
export function pageTree(pages: readonly WorkspaceFileEntry[]): PageFolder {
  const root: PageFolder = { path: "", folders: new Map(), pages: [] };
  for (const page of pages) {
    let cursor = root;
    const segments = page.path.split("/");
    for (let index = 0; index < segments.length - 1; index += 1) {
      const name = segments[index]!;
      let next = cursor.folders.get(name);
      if (!next) {
        next = { path: segments.slice(0, index + 1).join("/"), folders: new Map(), pages: [] };
        cursor.folders.set(name, next);
      }
      cursor = next;
    }
    cursor.pages.push(page);
  }
  return root;
}

// The Pages rows a person can see: folders first, then pages, each sorted
// by the name the row shows.
export function pageRows(tree: PageFolder, expanded: ReadonlySet<string>): HomeRowModel[] {
  const out: HomeRowModel[] = [];
  const walk = (folder: PageFolder, depth: number, parentKey: string) => {
    const folders = [...folder.folders.entries()].sort(([a], [b]) => collator.compare(a, b));
    for (const [name, child] of folders) {
      const open = expanded.has(child.path);
      const key = `pages:${child.path}/`;
      out.push({
        key,
        section: "pages",
        parentKey,
        depth,
        label: name,
        glyph: { glyph: "folder", open },
        open: null,
        menu: { path: child.path, kind: "folder" },
        folder: true,
        expanded: open,
      });
      if (open) walk(child, depth + 1, key);
    }
    const pages = folder.pages
      .map((page) => ({ page, title: fileDisplayName(page.path) }))
      .sort(
        (a, b) => collator.compare(a.title, b.title) || collator.compare(a.page.path, b.page.path),
      );
    for (const { page, title } of pages) {
      out.push({
        key: `pages:${page.path}`,
        section: "pages",
        parentKey,
        depth,
        label: title,
        glyph: { glyph: "markdown", icon: page.icon },
        open: page.path,
        menu: { path: page.path, kind: "file" },
        folder: false,
        expanded: false,
      });
    }
  };
  walk(tree, 1, "pages");
  return out;
}

// A Sketches, Visuals or Other files row: the file's name, then its folder.
export function fileRows(
  section: "sketches" | "visuals" | "other",
  files: readonly WorkspaceFileEntry[],
  lookup: ReadonlyMap<string, WorkspaceFileEntry>,
): HomeRowModel[] {
  return files.map((file) => ({
    key: `${section}:${file.path}`,
    section,
    parentKey: section,
    depth: 1,
    label: fileDisplayName(file.path),
    glyph: tabMark(file.path, lookup),
    open: file.path,
    menu: { path: file.path, kind: "file" },
    folder: false,
    expanded: false,
    ...(dirnameOf(file.path) ? { detail: dirnameOf(file.path) } : {}),
  }));
}

export type HomeLookup = {
  files: ReadonlyMap<string, WorkspaceFileEntry>;
  folders: ReadonlySet<string>;
  collectionFolders: ReadonlySet<string>;
  collectionIcons?: ReadonlyMap<string, string>;
  apps: ReadonlyMap<string, Pick<SitePackageInfo, "title" | "icon">>;
  dataCollections: readonly DataCollection[];
};

// The row a workspace path or tab path stands for in Pinned, or null when the
// workspace no longer has it.
function pinnedRow(path: string, lookup: HomeLookup): HomeRowModel | null {
  const base = {
    key: `pinned:${path}`,
    section: "pinned" as const,
    parentKey: "pinned",
    depth: 1,
    folder: false,
    expanded: false,
  };
  const tab = parseTab(path);
  if (tab.kind === "site") {
    const root = tab.siteRoot;
    const app = root === null ? undefined : lookup.apps.get(root);
    if (root === null || !app) return null;
    return {
      ...base,
      label: app.title,
      glyph: { glyph: "app", icon: app.icon },
      open: path,
      menu: { path: root, kind: "folder", object: true },
    };
  }
  if (tab.kind === "collection") {
    const folder = tab.collectionPath;
    if (folder === null || !lookup.collectionFolders.has(folder)) return null;
    return collectionRow(
      base,
      folder,
      lookup.collectionIcons?.get(folder) ?? lookup.files.get(`${folder}/collection.yaml`)?.icon,
    );
  }
  if (tab.kind === "transactionalCollection") {
    const collection = lookup.dataCollections.find(
      (entry) => entry.datasetPath === tab.datasetPath && entry.tableId === tab.tableId,
    );
    if (!collection) return null;
    return {
      ...base,
      label: collection.name,
      glyph: { glyph: "collection", icon: collection.icon },
      open: path,
      menu: datasetMenu(tab.datasetPath, {
        datasetId: collection.datasetId,
        datasetPath: tab.datasetPath,
        tableId: collection.tableId,
      }),
    };
  }
  if (tab.kind !== "file") return null;
  // A pin names an app or a Collection by its folder.
  const app = lookup.apps.get(path);
  if (app) {
    return {
      ...base,
      label: app.title,
      glyph: { glyph: "app", icon: app.icon },
      open: siteTabPath(path),
      menu: { path, kind: "folder", object: true },
    };
  }
  if (lookup.collectionFolders.has(path))
    return collectionRow(
      base,
      path,
      lookup.collectionIcons?.get(path) ?? lookup.files.get(`${path}/collection.yaml`)?.icon,
    );
  if (lookup.folders.has(path)) {
    return {
      ...base,
      label: basenameOf(path),
      glyph: { glyph: "folder", open: false },
      open: null,
      menu: { path, kind: "folder", object: true },
    };
  }
  const file = lookup.files.get(path);
  if (!file) return null;
  return {
    ...base,
    label: fileDisplayName(path),
    glyph: tabMark(path, lookup.files),
    open: path,
    menu: { path, kind: "file" },
  };
}

// A dataset Collection's menu is its folder's. One kept at the workspace's
// top has no folder of its own, so it has no menu.
function datasetMenu(
  datasetPath: string,
  dataCollection?: { datasetId: string; datasetPath: string; tableId: string },
): HomeRowModel["menu"] {
  const folder = dirnameOf(datasetPath);
  return folder
    ? { path: folder, kind: "folder", object: true, ...(dataCollection ? { dataCollection } : {}) }
    : null;
}

function collectionRow(
  base: Omit<HomeRowModel, "label" | "glyph" | "open" | "menu">,
  folder: string,
  icon?: string,
): HomeRowModel {
  return {
    ...base,
    label: basenameOf(folder),
    glyph: { glyph: "collection", icon },
    open: collectionTabPath(folder),
    menu: { path: folder, kind: "folder", object: true },
  };
}

// Pinned apps first, in pin order, then everything else pinned. An app
// pinned both ways shows once.
export function pinnedRows(
  pinnedApps: readonly string[],
  pinned: readonly string[],
  lookup: HomeLookup,
): HomeRowModel[] {
  const seen = new Set<string>();
  const out: HomeRowModel[] = [];
  for (const path of [...pinnedApps, ...pinned]) {
    if (seen.has(path)) continue;
    seen.add(path);
    const row = pinnedRow(path, lookup);
    if (row) out.push(row);
  }
  return out;
}

// A Collection that can't open shows its cause in place of its detail. One
// whose dataset.json files are in this workspace shows them in Files.
function unavailableWords(
  entry: DataCollection,
): Pick<HomeRowModel, "detail" | "unavailable" | "fix"> {
  const fix = entry.datasetPaths ?? [];
  if (entry.datasetAddressStatus === "ambiguous") {
    return {
      detail: `${fix.length} dataset.json files`,
      unavailable:
        "Several dataset.json files name this Collection. Keep one and remove the others.",
      fix,
    };
  }
  if (entry.datasetAddressStatus === "unreadable") {
    return {
      detail: "Cannot read dataset.json",
      unavailable:
        "dohc cannot read this Collection's dataset.json. Fix the file, or restore it from History.",
      fix,
    };
  }
  return {
    detail: "Not in this share",
    unavailable:
      "This share does not include the Collection's dataset.json. Ask the owner to include it.",
  };
}

type CollectionGroupingApp = Pick<
  SitePackageInfo,
  "root" | "title" | "icon" | "authority" | "declaredCollections"
>;

type CollectionGrouping = {
  groupBy: CollectionsGroupBy;
  apps: readonly CollectionGroupingApp[];
  collapsedGroups: ReadonlySet<string>;
};

type CollectionItem = {
  path: string | null;
  kind: "dataset" | "folder";
  toRow: (parentKey: string, depth: number, keyPrefix: string) => HomeRowModel;
};

export function collectionRows(
  data: readonly DataCollection[],
  collectionFolders: ReadonlySet<string>,
  grouping?: CollectionGrouping,
  collectionIcons?: ReadonlyMap<string, string>,
): HomeRowModel[] {
  const leaf = (parentKey: string, depth: number) => ({
    section: "collections" as const,
    parentKey,
    depth,
    folder: false,
    expanded: false,
  });
  const items: CollectionItem[] = [
    ...data.map((entry): CollectionItem => ({
      kind: "dataset",
      path: entry.datasetPath,
      toRow: (parentKey, depth, keyPrefix) => ({
        ...leaf(parentKey, depth),
        key: `${keyPrefix}${entry.datasetId}:${entry.tableId}`,
        label: entry.name,
        glyph: { glyph: "collection", icon: entry.icon },
        open:
          entry.datasetPath === null
            ? null
            : transactionalCollectionTabPath(entry.datasetPath, entry.tableId),
        menu:
          entry.datasetPath === null
            ? null
            : datasetMenu(entry.datasetPath, {
                datasetId: entry.datasetId,
                datasetPath: entry.datasetPath,
                tableId: entry.tableId,
              }),
        ...(entry.datasetPath === null
          ? unavailableWords(entry)
          : entry.archived
            ? { detail: "Archived" }
            : {}),
      }),
    })),
    ...[...collectionFolders]
      .sort((a, b) => collator.compare(basenameOf(a), basenameOf(b)))
      .map((folder): CollectionItem => ({
        kind: "folder",
        path: folder,
        toRow: (parentKey, depth, keyPrefix) =>
          collectionRow(
            { ...leaf(parentKey, depth), key: `${keyPrefix}${folder}/` },
            folder,
            collectionIcons?.get(folder),
          ),
      })),
  ];
  const flat = () => items.map((item) => item.toRow("collections", 1, "collections:"));
  if (!grouping || grouping.groupBy !== "app" || items.length === 0) return flat();

  const workspaceApps = grouping.apps.filter((app) => app.authority.kind === "workspace");
  if (workspaceApps.length === 0) return flat();

  const explicitApps = new Map<string, CollectionGroupingApp[]>();
  const index = (key: string, app: CollectionGroupingApp) => {
    const list = explicitApps.get(key);
    if (!list) explicitApps.set(key, [app]);
    else if (!list.some((existing) => existing.root === app.root)) list.push(app);
  };
  for (const app of workspaceApps) {
    for (const p of app.declaredCollections?.datasetPaths ?? []) index(`dataset:${p}`, app);
    for (const p of app.declaredCollections?.collectionPaths ?? []) index(`folder:${p}`, app);
  }
  const nonRootApps = workspaceApps
    .filter((app) => app.root !== ".")
    .sort((a, b) => b.root.length - a.root.length);

  const buckets = new Map<string, { app: CollectionGroupingApp; items: CollectionItem[] }>();
  const unmatched: CollectionItem[] = [];
  const put = (app: CollectionGroupingApp, item: CollectionItem) => {
    const bucket = buckets.get(app.root);
    if (bucket) bucket.items.push(item);
    else buckets.set(app.root, { app, items: [item] });
  };
  for (const item of items) {
    const matched = item.path === null ? undefined : explicitApps.get(`${item.kind}:${item.path}`);
    if (matched) {
      for (const app of matched) put(app, item);
      continue;
    }
    const colocated = item.path
      ? nonRootApps.find((app) => item.path === app.root || item.path!.startsWith(`${app.root}/`))
      : undefined;
    if (colocated) put(colocated, item);
    else unmatched.push(item);
  }
  if (buckets.size === 0) return flat();

  const rows: HomeRowModel[] = [];
  const pushGroup = (
    groupId: string,
    label: string,
    groupItems: readonly CollectionItem[],
    keyPrefix: string,
    glyph?: HomeGlyph,
  ) => {
    const key = `collections:group:${groupId}`;
    const open = !grouping.collapsedGroups.has(groupId);
    rows.push({
      key,
      section: "collections",
      parentKey: "collections",
      depth: 1,
      label,
      ...(glyph ? { glyph } : {}),
      open: null,
      menu: null,
      folder: true,
      expanded: open,
      groupId,
    });
    if (open) for (const item of groupItems) rows.push(item.toRow(key, 2, keyPrefix));
  };
  const sortedGroups = [...buckets.values()].sort(
    (a, b) =>
      collator.compare(a.app.title, b.app.title) || collator.compare(a.app.root, b.app.root),
  );
  for (const { app, items: groupItems } of sortedGroups) {
    pushGroup(`app:${app.root}`, app.title, groupItems, `collections:app:${app.root}:`, {
      glyph: "app",
      icon: app.icon,
    });
  }
  if (unmatched.length > 0) pushGroup("other", "Other", unmatched, "collections:other:");
  return rows;
}
