import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { accessRuleFolder, isFolderMarkerPath } from "./accessRuleFiles";
import type { ShareAccess } from "./shareSelector";

export {
  FOLDER_MARKER_FILE,
  FOLDER_MARKER_MAX_BYTES,
  accessRuleFolder,
  folderMarkerText,
  isFolderMarkerPath,
  isFolderRuleId,
  parseFolderMarker,
} from "./accessRuleFiles";

export type ReachViewer =
  | { readonly role: "owner" | "admin" }
  | {
      readonly role: "member";
      readonly level: ShareAccess;
    };

/**
 * The rules in one workspace Version. Each folder takes its level only from a
 * rule in exactly that folder. A rule in a folder spelled differently but one
 * place on some disk (case, Unicode form, trailing dots) can only hide it,
 * never widen it, so no spelling reaches a folder its twin hides.
 */
export interface AccessRuleSet {
  readonly exact: ReadonlyMap<string, ShareAccess | null>;
  readonly folded: ReadonlyMap<string, readonly (ShareAccess | null)[]>;
}

/** Builds a rule set from each ruled folder ("" for the root) and its rule; null is a rule that couldn't be read. */
export function accessRuleSet(
  entries: Iterable<readonly [string, ShareAccess | null]>,
): AccessRuleSet {
  const exact = new Map<string, ShareAccess | null>();
  const folded = new Map<string, (ShareAccess | null)[]>();
  for (const [folder, rule] of entries) {
    exact.set(folder, rule);
    const key = pathCollisionKey(folder);
    folded.set(key, [...(folded.get(key) ?? []), rule]);
  }
  return { exact, folded };
}

function folderChain(folder: string): string[] {
  const chain = [""];
  if (folder === "") return chain;
  const segments = folder.split("/");
  for (let index = 1; index <= segments.length; index += 1)
    chain.push(segments.slice(0, index).join("/"));
  return chain;
}

/**
 * The level a viewer has in a folder, or null when it is hidden from them.
 * Rules apply from the root down, the folder's own included; each replaces
 * the level above it, and one that leaves the viewer out hides everything
 * below it.
 */
export function folderLevel(
  rules: AccessRuleSet,
  viewer: ReachViewer,
  folder: string,
): ShareAccess | null {
  if (viewer.role !== "member") return "edit";
  let level: ShareAccess | null = viewer.level;
  for (const ancestor of folderChain(folder)) {
    const twins = rules.folded.get(pathCollisionKey(ancestor));
    if (!twins) continue;
    if (twins.includes(null)) return null;
    const own = rules.exact.get(ancestor);
    if (own !== undefined) level = own;
  }
  return level;
}

/** The level a viewer has on a file: its folder's, except that members never reach a marker. */
export function fileLevel(
  rules: AccessRuleSet,
  viewer: ReachViewer,
  path: string,
): ShareAccess | null {
  if (viewer.role !== "member") return "edit";
  if (isFolderMarkerPath(path)) return null;
  return folderLevel(rules, viewer, accessRuleFolder(path));
}
