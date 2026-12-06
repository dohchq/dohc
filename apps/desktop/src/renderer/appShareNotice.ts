import { isAppCollectionRecordPath } from "@dohc/security-contract/app-collection-checks";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { prepareSharePath, visibleSharePath } from "@dohc/security-contract/share-selector";

export interface DeclaredAppSite {
  readonly root: string;
  readonly declaredCollections?: {
    readonly datasetPaths: readonly string[];
    readonly collectionPaths: readonly string[];
  };
}

// What sharing these paths means for each Collection used by a shared app.
export type AppShareNotice =
  | {
      kind: "dataset";
      apps: string[];
      datasetPath: string;
      name: string | null;
      shared: string[];
      unshared: string[];
      unresolved: boolean;
    }
  | {
      kind: "collection";
      apps: string[];
      collectionPath: string;
      records: "all" | "some" | "none";
    };

const normalizePath = (raw: string) => {
  const parts: string[] = [];
  for (const segment of raw.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
};
const inside = (path: string, folder: string) =>
  folder === "." || path === folder || path.startsWith(`${folder}/`);
const depth = (folder: string) => (folder === "." ? 0 : folder.length);
const folderOf = (filePath: string) =>
  filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : ".";

function collectionSubfolders(site: DeclaredAppSite): string[] {
  const declared = site.declaredCollections;
  if (!declared) return [];
  return [...declared.collectionPaths, ...declared.datasetPaths.map(folderOf)].filter(
    (folder) => folder !== site.root && inside(folder, site.root),
  );
}

function siteSelected(
  site: DeclaredAppSite,
  paths: readonly string[],
  sites: readonly DeclaredAppSite[],
): boolean {
  const subCollections = collectionSubfolders(site);
  return paths.some((path) => {
    if (inside(site.root, path)) return true;
    if (!inside(path, site.root)) return false;
    if (subCollections.some((folder) => inside(path, folder))) return false;
    return !sites.some(
      (other) =>
        other.root !== site.root &&
        depth(other.root) > depth(site.root) &&
        inside(path, other.root),
    );
  });
}

export async function appShareNotices(
  rawPaths: readonly string[],
  sites: readonly DeclaredAppSite[],
  read: (path: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<AppShareNotice[]> {
  const paths = [...new Set(rawPaths.map(normalizePath).filter(Boolean))];
  if (paths.length === 0) return [];
  const scope = { paths, versionId: null };
  const datasetApps = new Map<string, string[]>();
  const collectionApps = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, app: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(app)) list.push(app);
    map.set(key, list);
  };
  for (const site of sites) {
    const declared = site.declaredCollections;
    if (!declared || !siteSelected(site, paths, sites)) continue;
    for (const datasetPath of declared.datasetPaths) push(datasetApps, datasetPath, site.root);
    for (const collectionPath of declared.collectionPaths)
      push(collectionApps, collectionPath, site.root);
  }
  const notices: AppShareNotice[] = [];
  for (const [datasetPath, apps] of datasetApps) {
    if (signal?.aborted) return [];
    const raw = await read(datasetPath).catch(() => null);
    if (signal?.aborted) return [];
    let name: string | null = null;
    let candidates = [datasetPath];
    let unresolved = true;
    if (raw !== null) {
      try {
        const parsed = parseDatasetDefinition(JSON.parse(raw), { descriptorPath: datasetPath });
        name = parsed.name;
        candidates = [datasetPath, parsed.schemaPath, parsed.operationsPath];
        unresolved = false;
      } catch {
        // Keep datasetPath as the only known rules path when dataset.json cannot be parsed.
      }
    }
    const shared: string[] = [];
    const unshared: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const prepared = prepareSharePath(candidate);
      if (!prepared || seen.has(prepared.path)) continue;
      seen.add(prepared.path);
      (visibleSharePath(scope, prepared) !== null ? shared : unshared).push(prepared.path);
    }
    notices.push({ kind: "dataset", apps, datasetPath, name, shared, unshared, unresolved });
  }
  for (const [collectionPath, apps] of collectionApps) {
    const records = paths.some((path) => inside(collectionPath, path))
      ? "all"
      : paths.some((path) => isAppCollectionRecordPath(collectionPath, path))
        ? "some"
        : "none";
    notices.push({ kind: "collection", apps, collectionPath, records });
  }
  return notices;
}
