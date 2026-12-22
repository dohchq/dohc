import {
  highestListedLevel,
  levelAtPath,
  listedFolderLevel,
  listedGroupLevel,
  parseListedReach,
  type ListedReach,
} from "@dohc/security-contract/listed-reach";
import {
  shareAccessRank,
  sharedCollectionLevel,
  type ShareAccess,
} from "@dohc/security-contract/share-selector";
import { isRecord } from "@dohc/workspace-core/records";
import { shareViewIdentityIsIntact } from "./shareViewMarker";
import { recordedShareSelector } from "./shareViewRecords";

/**
 * A share view's levels, as one answer every local gate asks: main's write
 * gate, record creation, chat writes, the CLI and MCP. A person and an agent
 * therefore get the same level at the same path.
 *
 * A joined workspace takes each path's level from the reach the relay last
 * listed (`ListedReach`), stored with the share view. Until that reach is
 * stored, and for a path share, every path takes the pinned grant's level.
 * The relay still decides every write, and a write it refuses follows the
 * refused-write path.
 */
export interface ShareViewLevels {
  /** The pinned grant's level. For a joined workspace this is the member level. */
  readonly member: ShareAccess | null;
  /**
   * Whether some Group takes the member's posts: the level a Group the reach
   * doesn't name takes, or any listed Group's, is Comment or Edit.
   */
  readonly postsInSomeGroup: boolean;
  /** The highest level anywhere, which decides whether a write offer shows at all. */
  readonly highest: ShareAccess | null;
  /** The level at a file path: an existing file's current path, or a new file's. */
  at(path: string): ShareAccess | null;
  /** The level inside a folder, "" for the root: where a new file in it lands. */
  in(folder: string): ShareAccess | null;
  /** The level in a Group, by its channel wire id. */
  group(channelWireId: string): ShareAccess | null;
}

const NO_LEVELS: ShareViewLevels = {
  member: null,
  postsInSomeGroup: false,
  highest: null,
  at: () => null,
  in: () => null,
  group: () => null,
};

const takesPosts = (level: ShareAccess | null) => level === "comment" || level === "edit";

/** The reach stored with a joined workspace's share view, or null when it has none or it is unreadable. */
export function storedShareViewReach(shareView: unknown): ListedReach | null {
  if (!isRecord(shareView)) return null;
  if (recordedShareSelector(shareView.grantedSelector)?.wholeWorkspace !== true) return null;
  return shareView.reach === undefined ? null : parseListedReach(shareView.reach);
}

const lower = (a: ShareAccess | null, b: ShareAccess | null): ShareAccess | null =>
  a === null || b === null ? null : shareAccessRank(a) <= shareAccessRank(b) ? a : b;

// The most folders or Groups a stored reach may list (`parseListedReach`).
const MAX_LISTED = 100_000;

/**
 * The stored reach with no level above the listed one, at every folder and
 * Group either names. It keeps the stored visibility, which the copy still
 * holds, so a pull under the listed one closes the copy for its rebuild. Its
 * `signature` is one the relay never serves, so a pull under the stored
 * visibility installs the listed levels again. One too large to store gives
 * no file level and View in every Group.
 */
export function narrowerReach(stored: ListedReach, listed: ListedReach): ListedReach {
  const signature = `narrowed:${stored.signature}`.slice(0, 512);
  const { visibilitySignature } = stored;
  const paths = new Set([...stored.folders, ...listed.folders].map(({ path }) => path));
  const wireIds = new Set(
    [...stored.groups, ...listed.groups].map(({ channelWireId }) => channelWireId),
  );
  if (paths.size > MAX_LISTED || wireIds.size > MAX_LISTED)
    return {
      signature,
      visibilitySignature,
      rootLevel: null,
      folders: [],
      groupDefault: "view",
      groups: [],
    };
  // Each folder takes its nearest listed folder's level, as `listedFolderLevel` does.
  const folderLevel = (reach: ListedReach) => {
    const levels = new Map(reach.folders.map(({ path, level }) => [path, level]));
    return (folder: string): ShareAccess | null => {
      for (let at = folder; at !== ""; at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) {
        const level = levels.get(at);
        if (level !== undefined) return level;
      }
      return reach.rootLevel;
    };
  };
  const groupLevel = (reach: ListedReach) => {
    const levels = new Map(reach.groups.map(({ channelWireId, level }) => [channelWireId, level]));
    return (channelWireId: string) => levels.get(channelWireId) ?? reach.groupDefault;
  };
  const [storedFolder, listedFolder] = [folderLevel(stored), folderLevel(listed)];
  const [storedGroup, listedGroup] = [groupLevel(stored), groupLevel(listed)];
  return {
    signature,
    visibilitySignature,
    rootLevel: lower(stored.rootLevel, listed.rootLevel),
    folders: [...paths].flatMap((path) => {
      const level = lower(storedFolder(path), listedFolder(path));
      return level === null ? [] : [{ path, level }];
    }),
    groupDefault: lower(stored.groupDefault, listed.groupDefault)!,
    groups: [...wireIds].map((channelWireId) => ({
      channelWireId,
      level: lower(storedGroup(channelWireId), listedGroup(channelWireId))!,
    })),
  };
}

/**
 * The levels a share view's marker gives. A damaged marker gives none, so
 * it offers and admits no write.
 */
export function shareViewLevels(shareView: unknown): ShareViewLevels {
  if (!isRecord(shareView) || !shareViewIdentityIsIntact(shareView)) return NO_LEVELS;
  const selector = recordedShareSelector(shareView.grantedSelector);
  return selector === null
    ? NO_LEVELS
    : grantLevels(selector, shareView.reach, shareView.editingNotReady === true);
}

/**
 * The levels a readable pinned grant gives with the reach stored beside it, if
 * any. A membership whose editing is not ready has no identity to send with,
 * so it takes View wherever it would take Edit: a change made then would never
 * be sent. A path share is pinned at View instead.
 */
export function grantLevels(
  selector: NonNullable<ReturnType<typeof recordedShareSelector>>,
  storedReach: unknown,
  editingNotReady = false,
): ShareViewLevels {
  const waits = editingNotReady && selector.wholeWorkspace === true;
  const cap = (level: ShareAccess | null): ShareAccess | null =>
    waits && level === "edit" ? "view" : level;
  const member = cap(selector.access);
  const reach =
    selector.wholeWorkspace === true && storedReach !== undefined
      ? parseListedReach(storedReach)
      : undefined;
  // A stored reach that can't be read gives no level, rather than the
  // member level it may have narrowed.
  if (reach === null) return { ...NO_LEVELS, member };
  if (reach === undefined) {
    // An included list's records take the share's level, its definition View,
    // and everything else in its folder none.
    const lists = selector.collectionFolders ?? [];
    const beside = (path: string) => lists.some((folder) => path.startsWith(`${folder}/`));
    return {
      member,
      postsInSomeGroup: takesPosts(selector.access),
      highest: member,
      at: (path) =>
        beside(path) && member !== null ? sharedCollectionLevel(lists, path, member) : member,
      in: (folder) => (beside(folder) && !lists.includes(folder) ? null : member),
      group: () => selector.access,
    };
  }
  return {
    member,
    // Group posts go through chat, not the file lane, so they keep their level.
    postsInSomeGroup:
      takesPosts(reach.groupDefault) || reach.groups.some((group) => takesPosts(group.level)),
    highest: cap(highestListedLevel(reach)),
    at: (path) => cap(levelAtPath(reach, path)),
    in: (folder) => cap(listedFolderLevel(reach, folder)),
    group: (channelWireId) => listedGroupLevel(reach, channelWireId),
  };
}
