import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";

export type FileRow = WorkspaceFileEntry;

// Explicit folder paths keep empty folders visible in the tree — exactly why
// listWorkspaceFiles returns a folders array beside files.
export type FolderInput = string;

export type TreeNode = {
  segment: string; // last path segment (e.g. "team" or "anna.md")
  fullPath: string; // unique key for state/expand maps
  file: FileRow | null; // the file that IS this node; null = folder
  children: TreeNode[];
};

type BuilderTreeNode = {
  segment: string;
  fullPath: string;
  file: FileRow | null;
  childrenBySegment: Map<string, BuilderTreeNode>;
};

// The last path segment — the name a tree row displays. Lives beside the tree
// model (rather than inline in the explorer) so row-render tests can spy it as
// their render-count probe (the chatFileMentions precedent).
// Build a tree from files + explicit folder rows. Obsidian-style: folders are
// first-class containers (can sit empty), files are leaves at their full path.
export function buildTree(
  files: ReadonlyArray<FileRow>,
  folders: ReadonlyArray<FolderInput> = [],
): TreeNode {
  const root: BuilderTreeNode = {
    segment: "",
    fullPath: "",
    file: null,
    childrenBySegment: new Map(),
  };

  for (const folder of folders) ensurePathNode(root, folder);

  for (const file of files) {
    ensurePathNode(root, file.path).file = file;
  }
  return materializeTree(root);
}

function ensurePathNode(root: BuilderTreeNode, path: string): BuilderTreeNode {
  const segments = path.split("/");
  let cursor = root;
  let acc = "";
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    let child = cursor.childrenBySegment.get(seg);
    if (!child) {
      child = {
        segment: seg,
        fullPath: acc,
        file: null,
        childrenBySegment: new Map(),
      };
      cursor.childrenBySegment.set(seg, child);
    }
    cursor = child;
  }
  return cursor;
}

// Sort order: folders before leaves (Obsidian/VS Code convention), ties
// broken alphabetically (locale-aware). A folder is `file === null` — an
// empty listed folder still sorts as a folder, never as a leaf.
function materializeTree(node: BuilderTreeNode): TreeNode {
  const children = [...node.childrenBySegment.values()].map(materializeTree);
  children.sort((a, b) => {
    const aIsFolder = a.file === null;
    const bIsFolder = b.file === null;
    if (aIsFolder !== bIsFolder) return aIsFolder ? -1 : 1;
    return a.segment.localeCompare(b.segment);
  });
  return {
    segment: node.segment,
    fullPath: node.fullPath,
    file: node.file,
    children,
  };
}

// True when `path` is one of `roots` or lives inside one of them.
export function isHiddenByRoots(path: string, roots: ReadonlySet<string>): boolean {
  if (roots.size === 0 || path === "" || path === ".") return false;
  if (roots.has(path)) return true;
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    if (roots.has(path.slice(0, slash))) return true;
  }
  return false;
}

// Filters files and folders owned by first-class sidebar objects (Apps,
// Collections, and Chat Groups) out of the default Files tree. Container
// folders (such as `apps/`) are pruned only when all their descendants were
// hidden backing folders; plain empty folders stay visible.
export function filterBackingFolders(
  files: ReadonlyArray<FileRow>,
  folders: ReadonlyArray<FolderInput>,
  backingRoots: ReadonlySet<string>,
): { files: FileRow[]; folders: FolderInput[]; hiddenCount: number } {
  if (backingRoots.size === 0) {
    return { files: [...files], folders: [...folders], hiddenCount: 0 };
  }
  const visibleFiles: FileRow[] = [];
  for (const file of files) {
    if (!isHiddenByRoots(file.path, backingRoots)) visibleFiles.push(file);
  }
  const backingAncestors = new Set<string>();
  for (const root of backingRoots) {
    for (let slash = root.indexOf("/"); slash !== -1; slash = root.indexOf("/", slash + 1)) {
      backingAncestors.add(root.slice(0, slash));
    }
  }
  const keptNonAncestorFolders: string[] = [];
  const candidateAncestors: string[] = [];
  for (const folder of folders) {
    if (isHiddenByRoots(folder, backingRoots)) continue;
    if (backingAncestors.has(folder)) candidateAncestors.push(folder);
    else keptNonAncestorFolders.push(folder);
  }
  const hasVisibleDescendant = (dir: string) => {
    const prefix = `${dir}/`;
    return (
      visibleFiles.some((f) => f.path.startsWith(prefix)) ||
      keptNonAncestorFolders.some((f) => f.startsWith(prefix))
    );
  };
  const visibleFolders = [
    ...keptNonAncestorFolders,
    ...candidateAncestors.filter(hasVisibleDescendant),
  ];
  const hiddenCount = files.length - visibleFiles.length + (folders.length - visibleFolders.length);
  return { files: visibleFiles, folders: visibleFolders, hiddenCount };
}
