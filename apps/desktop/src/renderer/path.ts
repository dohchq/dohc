export function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function dirnameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

export function normalizedPathSet(paths: readonly string[]): string[] {
  const normalized = paths.map((path) => {
    const segments: string[] = [];
    for (const segment of path.replaceAll("\\", "/").split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        segments.pop();
      } else {
        segments.push(segment);
      }
    }
    return segments.join("/");
  });
  return [...new Set(normalized)].sort((left, right) => left.localeCompare(right));
}

export function extensionOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
}

// A Data Collection's descriptor, the file that names its Lists.
export const isDatasetDescriptor = (path: string) =>
  path === "dataset.json" || path.endsWith("/dataset.json");

export const isHtmlPath = (path: string) => ["html", "htm"].includes(extensionOf(path));

// The folder each listed file shows beside its name when another file in the
// list shows the same name.
export function sharedNameFolders(
  files: Iterable<{ path: string; name: string }>,
): ReadonlyMap<string, string> {
  const byName = new Map<string, string[]>();
  for (const { path, name } of files) {
    const paths = byName.get(name);
    if (paths) paths.push(path);
    else byName.set(name, [path]);
  }
  const folders = new Map<string, string>();
  for (const paths of byName.values())
    if (paths.length > 1) for (const path of paths) folders.set(path, dirnameOf(path));
  return folders;
}
