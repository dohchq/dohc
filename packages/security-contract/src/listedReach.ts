import { accessRuleFolder, isFolderMarkerPath } from "./accessRuleFiles";
import { isShareAccessValue, shareAccessRank, type ShareAccess } from "./shareSelector";

/**
 * A member's reach as each of their share log pages lists it (`reach`): the
 * root's level and each folder where a rule gives the member a level other
 * than its parent's. A hidden folder is never listed, and the root is always
 * present, null when it is hidden. Groups list the same way: `groupDefault`
 * for a Group no rule sets apart, and each reachable Group whose rule gives
 * another level. A hidden Group is never listed.
 *
 * The relay keys both signatures, so they say only when the reach changed:
 * `signature` whenever the member's levels do, `visibilitySignature` only when
 * what they reach, or where they read History, does.
 */
export interface ListedReach {
  readonly signature: string;
  readonly visibilitySignature: string;
  readonly rootLevel: ShareAccess | null;
  readonly folders: readonly { readonly path: string; readonly level: ShareAccess }[];
  readonly groupDefault: ShareAccess;
  readonly groups: readonly { readonly channelWireId: string; readonly level: ShareAccess }[];
}

export const MAX_LISTED_FOLDERS = 100_000;
export const MAX_LISTED_GROUPS = 100_000;

function isSignature(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

/**
 * Reads a listed reach from the relay's answer or the share view's record,
 * or null when any part of it is unreadable. A folder path is exact, with no
 * leading or trailing slash and no empty segment; the root is not a listed
 * folder.
 */
export function parseListedReach(value: unknown): ListedReach | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isSignature(record.signature) || !isSignature(record.visibilitySignature)) return null;
  if (record.rootLevel !== null && !isShareAccessValue(record.rootLevel)) return null;
  if (!Array.isArray(record.folders) || record.folders.length > MAX_LISTED_FOLDERS) return null;
  const folders: { path: string; level: ShareAccess }[] = [];
  const seen = new Set<string>();
  for (const entry of record.folders as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { path, level } = entry as Record<string, unknown>;
    if (
      typeof path !== "string" ||
      path === "" ||
      path.length > 4096 ||
      path.split("/").some((segment) => segment === "")
    )
      return null;
    if (!isShareAccessValue(level) || seen.has(path)) return null;
    seen.add(path);
    folders.push({ path, level });
  }
  if (!isShareAccessValue(record.groupDefault)) return null;
  if (!Array.isArray(record.groups) || record.groups.length > MAX_LISTED_GROUPS) return null;
  const groups: { channelWireId: string; level: ShareAccess }[] = [];
  const seenGroups = new Set<string>();
  for (const entry of record.groups as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { channelWireId, level } = entry as Record<string, unknown>;
    if (typeof channelWireId !== "string" || channelWireId === "" || channelWireId.length > 256)
      return null;
    if (!isShareAccessValue(level) || seenGroups.has(channelWireId)) return null;
    seenGroups.add(channelWireId);
    groups.push({ channelWireId, level });
  }
  return {
    signature: record.signature,
    visibilitySignature: record.visibilitySignature,
    rootLevel: record.rootLevel,
    folders,
    groupDefault: record.groupDefault,
    groups,
  };
}

/** The member's level in a Group their copy holds: its listed level, else `groupDefault`. */
export function listedGroupLevel(reach: ListedReach, channelWireId: string): ShareAccess {
  return (
    reach.groups.find((group) => group.channelWireId === channelWireId)?.level ?? reach.groupDefault
  );
}

/** Index groups once for repeated lookups. A single lookup needs only the scan above. */
export function listedGroupLevels(reach: ListedReach) {
  const levels = new Map(reach.groups.map(({ channelWireId, level }) => [channelWireId, level]));
  return (channelWireId: string) => levels.get(channelWireId) ?? reach.groupDefault;
}

/**
 * The level of the nearest listed folder at or above `folder`, the root
 * included. Folders match exactly, as a rule applies only in exactly its own
 * folder (`folderLevel` in `accessRules.ts`).
 */
export function listedFolderLevel(
  reach: Pick<ListedReach, "rootLevel" | "folders">,
  folder: string,
): ShareAccess | null {
  return listedFolderLevels(reach)(folder);
}

/** Reuse the folder index when comparing all paths in two reaches. */
export function listedFolderLevels(reach: Pick<ListedReach, "rootLevel" | "folders">) {
  const listed = new Map(reach.folders.map(({ path, level }) => [path, level]));
  return (folder: string) => {
    for (let current = folder; current !== ""; current = accessRuleFolder(current)) {
      const level = listed.get(current);
      if (level !== undefined) return level;
    }
    return reach.rootLevel;
  };
}

/**
 * The level a member has at a path, or null when they have none: an existing
 * file takes the level at its current path, a new file the level at the path
 * it would take. Members never reach a folder marker. Every local gate asks this,
 * so a person and an agent get the same answer. The relay still decides each
 * write.
 */
export function levelAtPath(
  reach: Pick<ListedReach, "rootLevel" | "folders">,
  path: string,
): ShareAccess | null {
  if (isFolderMarkerPath(path)) return null;
  return listedFolderLevel(reach, accessRuleFolder(path));
}

/** The highest level the member has on any folder, or null when they reach none. */
export function highestListedLevel(reach: ListedReach): ShareAccess | null {
  let highest = reach.rootLevel;
  for (const { level } of reach.folders) {
    if (highest === null || shareAccessRank(level) > shareAccessRank(highest)) highest = level;
  }
  return highest;
}
