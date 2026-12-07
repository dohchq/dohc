import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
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

// The sidebar's Pinned and Collections rows, over the same listing the
// workspace tree shows. Nothing here reads a file's contents.

export type HomeSectionId = "pinned" | "collections";

export type HomeGlyph = TabMark | { glyph: "folder"; open: boolean };

export type HomeRowModel = {
  // Unique across the sidebar. The same Collection can be pinned and listed.
  key: string;
  section: HomeSectionId;
  parentKey: string;
  // 1 directly under the section heading.
  depth: number;
  label: string;
  glyph?: HomeGlyph;
  // What a click opens: a workspace path or a tab path. A Collection group or
  // a pinned folder opens nothing.
  open: string | null;
  // A pinned row's pin, as canonicalPinKey spells it. Unpinning removes it
  // from both places a pin can be kept.
  pin?: string;
  // The workspace path whose Explorer menu this row shows, its kind, and
  // whether the row is a folder-backed object (App, Collection, or folder).
  menu: {
    path: string;
    kind: "file" | "folder";
    object?: true;
    dataCollection?: { datasetId: string; datasetPath: string; tableId: string };
  } | null;
  // Collection groups fold; everything else is a leaf.
  folder: boolean;
  expanded: boolean;
  groupId?: string;
  // Muted text at the end of the row, such as "Archived".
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

export type HomeLookup = {
  files: ReadonlyMap<string, WorkspaceFileEntry>;
  folders: ReadonlySet<string>;
  collectionFolders: ReadonlySet<string>;
  collectionIcons?: ReadonlyMap<string, string>;
  apps: ReadonlyMap<string, Pick<SitePackageInfo, "title" | "icon"> & { missing?: boolean }>;
  dataCollections: readonly DataCollection[];
};

/**
 * The App a pin names: an App tab's root, or a folder `isAppRoot` says holds
 * an App. Apps are pinned in the settings file by root and in the workspace's
 * pins by tab, so this is what tells the two apart from other pins.
 */
export function appRootFromPin(
  pin: string,
  isAppRoot: (path: string) => boolean = () => false,
): string | null {
  const tab = parseTab(pin);
  if (tab.kind === "site") return tab.siteRoot;
  return tab.kind === "file" && isAppRoot(pin) ? pin : null;
}

/** One spelling per pinned thing: an App's tab, or the pin itself. */
export function canonicalPinKey(
  pin: string,
  isAppRoot: (path: string) => boolean = () => false,
): string {
  const root = appRootFromPin(pin, isAppRoot);
  return root === null ? pin : siteTabPath(root);
}

function appPinnedRow(
  base: Omit<HomeRowModel, "label" | "glyph" | "open" | "menu">,
  root: string,
  app: Pick<SitePackageInfo, "title" | "icon"> & { missing?: boolean },
  openPath: string,
): HomeRowModel {
  if (app.missing) {
    return {
      ...base,
      label: app.title,
      glyph: { glyph: "app", icon: app.icon },
      open: null,
      menu: null,
      detail: "Missing",
      unavailable: "This app's folder is no longer in the workspace.",
    };
  }
  return {
    ...base,
    label: app.title,
    glyph: { glyph: "app", icon: app.icon },
    open: openPath,
    menu: { path: root, kind: "folder", object: true },
  };
}

// The row a workspace path or tab path stands for in Pinned, or null when the
// workspace no longer has it.
function pinnedRow(path: string, pin: string, lookup: HomeLookup): HomeRowModel | null {
  const base = {
    key: `pinned:${pin}`,
    pin,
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
    return appPinnedRow(base, root, app, path);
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
  if (app) return appPinnedRow(base, path, app, siteTabPath(path));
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

// Pinned apps first, in pin order, then everything else pinned. An App pinned
// both by its root and by its tab shows once. A pinned App shows only once
// the Apps read knows it, never as a plain folder.
export function pinnedRows(
  pinnedApps: readonly string[],
  pinned: readonly string[],
  lookup: HomeLookup,
): HomeRowModel[] {
  const seen = new Set<string>();
  const out: HomeRowModel[] = [];
  const isAppRoot = (path: string) => lookup.apps.has(path);
  for (const [path, pin] of [
    ...pinnedApps.map((root) => [siteTabPath(root), siteTabPath(root)] as const),
    ...pinned.map((path) => [path, canonicalPinKey(path, isAppRoot)] as const),
  ]) {
    if (seen.has(pin)) continue;
    seen.add(pin);
    const row = pinnedRow(path, pin, lookup);
    if (row) out.push(row);
  }
  return out;
}

// A Collection that can't open shows its cause in place of its detail. One
// whose dataset.json files are in this workspace shows them in the tree.
export function unavailableWords(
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
