import {
  isShareAccessValue,
  isShareablePathList,
  isValidShareVersionId,
  MAX_CANVAS_SHARE_LISTS,
  type ShareAccess,
} from "@dohc/security-contract/share-selector";
import {
  highestListedLevel,
  parseListedReach,
  type ListedReach,
} from "@dohc/security-contract/listed-reach";
import type { ShareViewSelector } from "./shareViewInfo";
import {
  formatSize,
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
} from "./workspaceEngineCaptureLimits";

export interface UnjournalablePath {
  path: string;
  reason:
    | "oversized-text"
    | "oversized-binary"
    | "non-utf8"
    | "non-file-replacement"
    | "local-collision"
    | "spelling-collision"
    | "unreadable";
  // Another path to name beside this one, such as a file blocking a folder.
  owner?: string;
}

function namedPaths(paths: readonly UnjournalablePath[]): string {
  const named = paths
    .slice(0, 3)
    .map((entry) => entry.path)
    .join(", ");
  return paths.length > 3 ? `${named}, and ${paths.length - 3} more` : named;
}

export function unjournalablePathMessages(paths: readonly UnjournalablePath[]): string[] {
  const groups = new Map<UnjournalablePath["reason"], UnjournalablePath[]>();
  for (const path of paths) {
    const group = groups.get(path.reason) ?? [];
    group.push(path);
    groups.set(path.reason, group);
  }
  const messages: string[] = [];
  for (const reason of [
    "oversized-text",
    "oversized-binary",
    "non-utf8",
    "non-file-replacement",
    "local-collision",
    "spelling-collision",
    "unreadable",
  ] as const) {
    const group = groups.get(reason);
    if (!group || group.length === 0) continue;
    const shown =
      reason === "local-collision"
        ? [...new Set(group.map((entry) => entry.owner ?? entry.path))].map((path) => ({
            path,
            reason,
          }))
        : group;
    const names = namedPaths(shown);
    const one = shown.length === 1;
    if (reason === "oversized-text") {
      messages.push(
        `${names} ${one ? "is" : "are"} larger than the ${formatSize(MAX_ENGINE_CAPTURE_TEXT_BYTES)} text limit. ` +
          `Make ${one ? "this file" : "these files"} smaller.`,
      );
    } else if (reason === "oversized-binary") {
      messages.push(
        `${names} ${one ? "is" : "are"} larger than the ${formatSize(MAX_ENGINE_CAPTURE_BINARY_BYTES)} binary limit. ` +
          `Make ${one ? "this file" : "these files"} smaller.`,
      );
    } else if (reason === "non-utf8") {
      messages.push(
        `${names} ${one ? "is" : "are"} not readable as text. ` +
          `Save ${one ? "this file" : "these files"} as UTF-8 text.`,
      );
    } else if (reason === "non-file-replacement") {
      messages.push(
        `${names} ${one ? "replaces a tracked file" : "replace tracked files"} with a folder or another entry. ` +
          `Restore ${one ? "the file" : "the files"} or move ${one ? "the conflicting entry" : "the conflicting entries"}.`,
      );
    } else if (reason === "local-collision") {
      messages.push(
        `${names} ${one ? "already has a file" : "already have files"} from this machine. ` +
          `Move or rename ${one ? "this file" : "these files"} to receive the shared ${group.length === 1 ? "file" : "files"}.`,
      );
    } else if (reason === "spelling-collision") {
      const owner = one ? group[0]!.owner : undefined;
      messages.push(
        owner === undefined
          ? `This machine treats ${names} each as the same name as another shared file. Ask the person who shared the files to rename them.`
          : `This machine treats ${names} and ${owner} as the same name. Ask the person who shared the files to rename one of them.`,
      );
    } else {
      messages.push(
        `dohc could not read ${names}. ` +
          `Close anything using ${one ? "this file" : "these files"}, or wait.`,
      );
    }
  }
  return messages;
}

// A spelling collision holds nothing of this machine's, so it never stops
// changes from being sent.
export function assertShareChangesJournalable(unjournalable: readonly UnjournalablePath[]): void {
  const paths = unjournalable.filter((path) => path.reason !== "spelling-collision");
  if (paths.length === 0) return;
  const one = paths.length === 1;
  throw new Error(
    `dohc did not send your changes. ${unjournalablePathMessages(paths).join(" ")} ` +
      `Fix ${one ? "this file" : "these files"}, then send your changes again.`,
  );
}

// A held spelling's file is the file of the spelling that owns it, so saving,
// moving or deleting the held one would write over the owner's.
export function assertHeldSpellingsUnchanged(unjournalable: readonly UnjournalablePath[]): void {
  const held = unjournalable.filter((path) => path.reason === "spelling-collision");
  if (held.length === 0) return;
  throw new Error(
    `dohc did not change ${namedPaths(held)}. ${unjournalablePathMessages(held).join(" ")}`,
  );
}

export class SharePinInvalidError extends Error {
  constructor(readonly shareId: string) {
    super(
      `Share ${shareId} has no readable pinned selector; ` +
        "its record is damaged and the share must be added again.",
    );
    this.name = "SharePinInvalidError";
  }
}

/** Whether `value` is a list of folders the relay could have stated as a canvas share's Document Collections. */
export function isSharedCollectionFolders(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_CANVAS_SHARE_LISTS &&
    isShareablePathList(value)
  );
}

export function recordedShareSelector(value: unknown): ShareViewSelector | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as {
    paths?: unknown;
    versionId?: unknown;
    access?: unknown;
    wholeWorkspace?: unknown;
    collectionFolders?: unknown;
  };
  if (candidate.wholeWorkspace !== undefined) {
    if (
      candidate.wholeWorkspace !== true ||
      !Array.isArray(candidate.paths) ||
      candidate.paths.length !== 0 ||
      candidate.versionId !== null ||
      !isShareAccessValue(candidate.access)
    )
      return null;
    return { paths: [], versionId: null, access: candidate.access, wholeWorkspace: true };
  }
  if (!Array.isArray(candidate.paths)) return null;
  if (!isShareablePathList(candidate.paths)) return null;
  if (candidate.versionId !== null && !isValidShareVersionId(candidate.versionId)) {
    return null;
  }
  if (candidate.paths.length === 0 && candidate.versionId === null) return null;
  if (!isShareAccessValue(candidate.access)) return null;
  const { collectionFolders } = candidate;
  if (collectionFolders !== undefined && !isSharedCollectionFolders(collectionFolders)) return null;
  return {
    paths: [...(candidate.paths as string[])],
    versionId: isValidShareVersionId(candidate.versionId) ? candidate.versionId : null,
    access: candidate.access,
    ...(collectionFolders === undefined ? {} : { collectionFolders: [...collectionFolders] }),
  };
}

/** A file selector as the relay states it, at `access`, or null when it can't be one. */
export function statedShareSelector(
  selector: Readonly<Record<string, unknown>>,
  access: unknown,
): ShareViewSelector | null {
  return recordedShareSelector({ ...selector, access, collectionFolders: selector.collections });
}

export type GrantedSelector = {
  readonly paths: readonly string[];
  readonly versionId: string | null;
  readonly access: ShareAccess;
  readonly wholeWorkspace?: true;
  readonly collectionFolders?: readonly string[];
};

type EngineGrantedSelector = {
  paths: string[];
  versionId: string | null;
  access: ShareAccess;
  wholeWorkspace?: true;
  reach?: {
    signature: string;
    visibilitySignature: string;
    rootLevel: ShareAccess | null;
    folders: { path: string; level: ShareAccess }[];
  };
};

/**
 * The pinned grant a share RPC carries: every dimension, always. The lists a
 * canvas share includes go as folders beside the canvas; the relay sends only
 * their records and definitions, and the desktop's gates admit nothing else. A
 * membership also carries the reach it last stored, which opens its lanes
 * on the highest level it lists and tells the pull which pages it can apply.
 */
export function engineGrantedSelector(
  selector: GrantedSelector,
  reach?: ListedReach | null,
): EngineGrantedSelector {
  return {
    paths: [...selector.paths, ...(selector.collectionFolders ?? [])],
    versionId: selector.versionId,
    access: selector.access,
    ...(selector.wholeWorkspace === true ? { wholeWorkspace: true as const } : {}),
    ...(selector.wholeWorkspace === true && reach
      ? { reach: { ...reach, folders: reach.folders.map(({ path, level }) => ({ path, level })) } }
      : {}),
  };
}

/**
 * The pin at the level the relay states now, or null when nothing changed or
 * the statement is of another scope. A copy opened by a dohc that didn't know
 * included lists follows its level and gains no list.
 */
export function sharePinAtStatedLevel(pinned: unknown, stated: unknown): ShareViewSelector | null {
  const pin = recordedShareSelector(pinned);
  const statement = recordedShareSelector(stated);
  if (
    pin === null ||
    statement === null ||
    pin.access === statement.access ||
    pin.versionId !== statement.versionId ||
    pin.wholeWorkspace !== statement.wholeWorkspace ||
    pin.paths.length !== statement.paths.length ||
    pin.paths.some((path, index) => path !== statement.paths[index]) ||
    (pin.collectionFolders !== undefined &&
      pin.collectionFolders.join("\0") !== statement.collectionFolders?.join("\0"))
  ) {
    return null;
  }
  return { ...pin, access: statement.access };
}

// Whether a copy can send file changes. A membership can wherever its stored
// reach lists Edit, whatever its member level. A reach dohc can't read lists
// no level.
export function shareViewSendsFiles(
  shareView: { grantedSelector?: unknown; reach?: unknown } | null | undefined,
): boolean {
  const grantedSelector = recordedShareSelector(shareView?.grantedSelector);
  if (!grantedSelector) return false;
  const reach =
    grantedSelector.wholeWorkspace === true && shareView?.reach !== undefined
      ? parseListedReach(shareView.reach)
      : undefined;
  const highest = reach === undefined ? grantedSelector.access : reach && highestListedLevel(reach);
  return highest === "edit";
}

// A membership's copy sends with an identity it records once its levels list
// Edit. Until then it is marked editingNotReady, and every write gate gives it
// View where it would give Edit. A copy keeps waiting when its levels change,
// and starts to wait when they first list Edit.
export function membershipWaitsToSend(
  before:
    | { grantedSelector?: unknown; reach?: unknown; editingNotReady?: unknown }
    | null
    | undefined,
  after: { grantedSelector?: unknown; reach?: unknown },
): boolean {
  if (recordedShareSelector(after.grantedSelector)?.wholeWorkspace !== true) return false;
  return (
    shareViewSendsFiles(after) && (before?.editingNotReady === true || !shareViewSendsFiles(before))
  );
}

export function shareViewIdentitySelector(input: {
  shareView:
    | {
        grantedSelector?: unknown;
        ended?: boolean;
        relayUrl?: string | null;
        reach?: unknown;
      }
    | null
    | undefined;
  relayUrl: string | null | undefined;
  relayUrlsMatch: (left: string, right: string) => boolean;
}): ShareViewSelector | null {
  const { shareView, relayUrl, relayUrlsMatch } = input;
  if (!shareView || shareView.ended === true) return null;
  const grantedSelector = recordedShareSelector(shareView.grantedSelector);
  if (!grantedSelector || !shareViewSendsFiles(shareView)) return null;
  if (!relayUrl) return null;
  if (shareView.relayUrl && !relayUrlsMatch(relayUrl, shareView.relayUrl)) {
    return null;
  }
  return grantedSelector;
}
