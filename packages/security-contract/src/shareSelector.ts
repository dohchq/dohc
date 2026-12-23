import { validateUserWritePath } from "@dohc/workspace-core";
import { isFolderMarkerPath } from "./accessRuleFiles";
import { classifyEngineFilePath } from "./enginePathFloor";

const preparedPaths = new WeakSet<PreparedSharePath>();
class PreparedSharePath {
  private constructor(readonly path: string) {
    Object.freeze(this);
  }
  static prepare(path: string): PreparedSharePath | null {
    const validated = validateUserWritePath(path);
    if (!validated.ok) return null;
    if (classifyEngineFilePath(validated.normalized).kind !== "tracked") return null;
    const prepared = new PreparedSharePath(validated.normalized);
    preparedPaths.add(prepared);
    return prepared;
  }
}

/** Validate immutable inventory paths once. This carries no selector decision. */
export const prepareSharePath = (path: string) => PreparedSharePath.prepare(path);

/**
 * A file scope. `wholeWorkspace` selects every tracked path on main, current
 * and future. Only the relay grants it, for a workspace member's reach. A
 * desktop keeps it as a membership's pin and sends it with each share RPC so
 * the engine applies the same reach; the relay never reads it from a client.
 * It names no paths and no version, or it selects nothing.
 *
 * `collectionFolders` are the Document Collections a canvas share includes, as
 * the recipient's copy keeps them. They select what `sharedCollectionOf` does.
 *
 * No scope selects a folder marker. Only the relay writes one.
 */
export interface ShareFileScope {
  paths: readonly string[];
  versionId: string | null;
  wholeWorkspace?: boolean;
  collectionFolders?: readonly string[];
  levelAt?: (path: string) => ShareAccess | null;
}

/** The normalized tracked path selected by a file scope, or null. Versions are checked by the caller. */
export function visibleSharePath(
  selector: ShareFileScope,
  path: string | PreparedSharePath,
): string | null {
  const prepared =
    typeof path === "string" ? prepareSharePath(path) : preparedPaths.has(path) ? path : null;
  if (!prepared) return null;
  const normalized = prepared.path;
  if (selector.levelAt && selector.levelAt(normalized) === null) return null;
  if (isFolderMarkerPath(normalized)) return null;
  if (selector.wholeWorkspace === true) {
    return selector.paths.length === 0 && selector.versionId === null ? normalized : null;
  }
  const selected =
    selector.paths.length === 0
      ? selector.versionId !== null
      : selector.paths.some(
          (granted) => normalized === granted || normalized.startsWith(`${granted}/`),
        ) || sharedCollectionOf(selector.collectionFolders ?? [], normalized) !== null;
  return selected ? normalized : null;
}

/** The most lists, of both kinds, one canvas share includes. */
export const MAX_CANVAS_SHARE_LISTS = 64;

/** The file that makes a folder a Document Collection. */
export const SHARED_COLLECTION_DEFINITION = "collection.yaml";

/**
 * The folder, of the Document Collections a canvas share includes, that holds
 * `path` as something the share serves: its definition, or a Markdown record
 * directly inside it. Everything else in the folder, such as automations,
 * images and subfolders, stays with the owner.
 */
export function sharedCollectionOf(folders: readonly string[], path: string): string | null {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return null;
  const folder = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (name !== SHARED_COLLECTION_DEFINITION && !/\.md$/iu.test(name)) return null;
  return folders.includes(folder) ? folder : null;
}

/**
 * What a canvas share at `access` allows on `path` through the Document
 * Collections it includes, or null when they don't hold it. Records take the
 * share's level. The definition is the owner's: everyone else only reads it.
 */
export function sharedCollectionLevel(
  folders: readonly string[],
  path: string,
  access: ShareAccess,
): ShareAccess | null {
  if (sharedCollectionOf(folders, path) === null) return null;
  return path.endsWith(`/${SHARED_COLLECTION_DEFINITION}`) ? "view" : access;
}

/** The folders of the Document Collections a grant's canvas still shares. */
export function sharedCollectionFolders(grant: {
  selector: { kind?: unknown; collections?: readonly string[] } | null;
  endedCollections?: readonly string[];
}): string[] {
  const { selector, endedCollections = [] } = grant;
  return selector && selector.kind === undefined
    ? (selector.collections ?? []).filter((path) => !endedCollections.includes(path))
    : [];
}

/** Whether a chat link's path names a file the scope covers, spelled exactly as the scope reads it. No scope covers nothing. */
export function shareCoversLinkPath(selector: ShareFileScope | null, path: string): boolean {
  const prepared = selector ? prepareSharePath(path) : null;
  return (
    prepared !== null && prepared.path === path && visibleSharePath(selector!, prepared) !== null
  );
}

// The share selector's VERSION and ACCESS dimensions, as one rule in one
// place.
//
// The relay applies it when it creates a selector (`validateShareSelector` in
// services/sync-relay/src/shareFilter.ts). Every recipient surface that reads
// a selector back — the relay's share metadata response, and the desktop's own
// registry record — must apply the same rule, because a version-bearing
// selector with no paths grants the whole tracked workspace. A version id the
// relay would never have issued (empty, padded, or unbounded) must therefore
// never be read as one, or damage becomes the widest grant there is.
//
// Restating the rule per surface is what let `""` through the registry read
// while the relay refused it at creation. It lives here so there is nothing
// to restate.

/**
 * Budget for a share's version id. Bounded because it crosses the wire.
 *
 * The unit is UTF-16 code units — what `String.length` counts — so one astral
 * character spends two. Every surface that reports this limit must say that
 * unit: "characters" would misreport an astral id by half. The engine twin
 * (`crates/dohc-engine-sync/src/share.rs`) counts the same unit.
 */
export const MAX_SHARE_VERSION_ID_CHARS = 128;

/**
 * Whether `value` is a version id the relay could have issued: a non-empty,
 * untrimmed-free string within the budget above. `null` and `undefined` are
 * not version ids — a selector that follows main carries no version, and
 * callers must handle that state explicitly rather than through this check.
 */
export function isValidShareVersionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= MAX_SHARE_VERSION_ID_CHARS
  );
}

/**
 * How many paths one selector may carry, and how long each may be.
 *
 * Both live here so the minting side and every reading side agree on one
 * number. A reader that ignores a cap the writer enforces will accept a
 * selector the relay would never have issued — the count is the same class of
 * gap as the length, and a 101-path grant read back as healthy is a grant
 * nobody could have made.
 */
export const MAX_SHARE_PATHS = 100;

export const MAX_SHARE_PATH_CHARS = 1024;

/**
 * Whether `paths` is a path LIST the relay could have issued: within the
 * count cap, and every entry a path it could have issued.
 */
export function isShareablePathList(paths: readonly unknown[]): boolean {
  return paths.length <= MAX_SHARE_PATHS && paths.every(isShareablePath);
}

/**
 * Whether `value` is a path the relay could have issued in a share selector.
 *
 * The relay accepts a path only if it is a non-empty string that validates,
 * normalizes to itself, and classifies as tracked — it stores the NORMALIZED
 * form, so anything else is a path it never wrote (`validateShareSelector` in
 * `services/sync-relay/src/shareFilter.ts`, which expands the same rule into
 * separate branches because it owes distinct error codes at create time).
 *
 * The length cap lives here too, so the minting side and every reading side
 * agree on one number instead of two that can drift.
 *
 * Every surface that reads a selector back applies this, for the same reason
 * the version rule lives here: a reader that accepts more than the writer
 * issues will accept damage, and `""` is the path-shaped version of the empty
 * version id that got through once already.
 */
export function isShareablePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SHARE_PATH_CHARS) {
    return false;
  }
  const validated = validateUserWritePath(value);
  if (!validated.ok || validated.normalized !== value) return false;
  return classifyEngineFilePath(validated.normalized).kind === "tracked";
}

/**
 * The file-share access levels, in the order the UI offers
 * them. `view` is the narrowest.
 *
 * The chat selector's own binary `access` is a different field on a
 * different selector kind. It is not this rule.
 */
export const SHARE_ACCESS_VALUES = ["view", "comment", "edit"] as const;

export type ShareAccess = (typeof SHARE_ACCESS_VALUES)[number];

export function shareAccessRank(access: string): number {
  return (SHARE_ACCESS_VALUES as readonly string[]).indexOf(access);
}

/**
 * Whether `value` is a level the relay could have issued: exactly one of the
 * three lowercase strings above. No case folding and no trimming — a level a
 * surface cannot read is not a narrower grant, it is an unreadable one.
 *
 * The engine twin (`ShareAccess::parse` in
 * `crates/dohc-engine-sync/src/share.rs`) accepts the same set, held to this
 * function vector by vector in
 * `crates/dohc-engine-sync/tests/security_contract.rs`.
 */
export function isShareAccessValue(value: unknown): value is ShareAccess {
  return typeof value === "string" && (SHARE_ACCESS_VALUES as readonly string[]).includes(value);
}
