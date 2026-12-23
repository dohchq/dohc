import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { isRecord } from "@dohc/workspace-core/records";
import { relayUrlsMatch } from "@dohc/workspace-contracts/relay-values";
import { JOINED_BY_ANOTHER_ACCOUNT } from "../ipc/joinedAccountWords";
import {
  shareViewGranterEmail,
  shareViewIdentityIsIntact,
  shareViewIsPresent,
} from "./shareViewMarker";
import { shareViewLevels, type ShareViewLevels } from "./shareViewReach";
import { recordedShareSelector } from "./shareViewRecords";

/** A local edit must not reach a connected home, even while sync is paused. */
export function writableLocalHome(workspace: {
  rootPath?: string;
  remote?: unknown;
  pausedRemote?: unknown;
  shareView?: unknown;
}) {
  return (
    !!workspace.rootPath &&
    !workspace.remote &&
    !workspace.pausedRemote &&
    !shareViewIsPresent(workspace.shareView)
  );
}

// The LOCAL-WRITE gate for a share view, as one rule in one place.
//
// sharedView.test.ts checks ShareViewFiles.change (writableSelector) admission,
// journaling, and proposals against one grant table.
// These surfaces fail in opposite directions when they disagree:
//
//   main's `assertWritableWorkspace` decides whether a write handler runs at
//   all. Read it too widely and someone else's files become writable.
//
//   `ShareViewFiles.change` decides where the write lands. Read it too
//   narrowly and the recipient edits a file whose change nothing journals, so
//   nothing can ever be sent.
//
//   `requireShareViewProposalScope` decides whether the recipient may send
//   what it wrote.
//
// Each asks `shareViewWriteLevel` with the place it writes: a path, a folder,
// a Group, or somewhere when the place is not known yet.
//
// It lives here rather than inside main's IPC closure so tests drive the real
// rule: a hand-copied re-implementation in a test proves only that the copy
// behaves.
export interface ShareViewWriteScope {
  // The highest level the share view has anywhere, or null when the grant
  // cannot be read or the marker lost its identity. For a path share, or a
  // joined workspace with no stored reach yet, the level the PINNED grant
  // names.
  access: ShareAccess | null;
  // The level in one Group, by channel wire id, and whether some Group takes
  // posts. Absent, every Group takes `access`.
  levelInGroup?: (channelWireId: string) => ShareAccess | null;
  postsInSomeGroup?: boolean;
  // The level at one path and inside one folder (`shareViewLevels`). Absent,
  // every path takes `access`.
  levelAt?: (path: string) => ShareAccess | null;
  levelIn?: (folder: string) => ShareAccess | null;
  ended: boolean;
  // The pinned grant is the whole workspace: a copy left from a membership.
  // Memberships ended, so it takes no write even before a check says so.
  membership?: boolean;
  // Who is signed in, for a share view that has not ended. Absent when the
  // marker does not record the account that received it, which has no level.
  writer?: ShareViewWriter;
}

/**
 * Who is signed in, against the account that received a share. Its level
 * belongs to that account, so "other" takes no local write and sends nothing.
 * Signed out, a local change still lands and is sent once that account is
 * back, while a relay action has no account to go as. Three values, so
 * neither door can borrow the other's answer. A door that can run before the
 * saved sign-in is read waits for it first (`warmCredentialCache`): that read
 * needs no network, so the right person is never held up offline.
 */
export type ShareViewWriter = "joined" | "other" | "signed-out";

/**
 * Whether these credentials are the account that received this share, on the
 * relay it came through. A relay-bound door asks this before it sends.
 */
export function joinedByAccount<Credentials extends { userId: string; relayUrl?: string }>(
  view: { relayUrl?: unknown; recipientUserId?: unknown } | null | undefined,
  credentials: Credentials | null | undefined,
): credentials is Credentials & { relayUrl: string } {
  return (
    !!credentials?.relayUrl &&
    typeof view?.relayUrl === "string" &&
    !!view.relayUrl &&
    relayUrlsMatch(credentials.relayUrl, view.relayUrl) &&
    view.recipientUserId === credentials.userId
  );
}

export function shareViewWriterOf(
  view: { relayUrl?: unknown; recipientUserId?: unknown },
  credentials: { userId: string; relayUrl?: string } | null,
): ShareViewWriter {
  if (credentials === null) return "signed-out";
  // A copy that does not record its relay is checked by account alone.
  return joinedByAccount({ ...view, relayUrl: view.relayUrl || credentials.relayUrl }, credentials)
    ? "joined"
    : "other";
}

/** A relay action on a received share asked for while another account is signed in. */
export class ReceivedByAnotherAccountError extends Error {}

/**
 * The sign-in a relay action on a received share goes as: the account that
 * received it, or a refusal. Ask in the same step that takes the token, after
 * every wait, since the account can change during one.
 */
export function receivedShareSignIn<Credentials extends { userId: string; relayUrl?: string }>(
  view: { relayUrl?: unknown; recipientUserId?: unknown },
  credentials: Credentials | null,
): Credentials & { relayUrl: string } {
  if (!credentials?.relayUrl) throw new Error("Sign in to your server first.");
  if (typeof view.relayUrl === "string" && !relayUrlsMatch(credentials.relayUrl, view.relayUrl))
    throw new ReceivedByAnotherAccountError("Sign in to the server this share came from.");
  if (shareViewWriterOf(view, credentials) === "other")
    throw new ReceivedByAnotherAccountError(JOINED_BY_ANOTHER_ACCOUNT);
  return { ...credentials, relayUrl: credentials.relayUrl };
}

export const SHARE_VIEW_EMPTY_FOLDER_REFUSAL =
  "A shared view cannot hold an empty folder. Make a file in the folder you want.";

/**
 * Where a write lands:
 * - a file's `path`: an existing file's current path, or a new file's;
 * - a `folder`, "" for the root: where a new file in it lands;
 * - a `group`, by channel wire id: that Group's posts, at its rule's level;
 * - `"somewhere"`: any folder, for a create offer before its folder is known
 *   and for sending what waits. Each change is judged again at its own path,
 *   here when it is made and by the relay when it is sent.
 */
export type ShareViewWritePlace =
  | { path: string }
  | { folder: string }
  | { group: string }
  | "somewhere";

/**
 * The level at which a share view takes the recipient's own write at one
 * place, or null where it takes none. Every local write gate asks this, so a
 * person and an agent get the same answer at the same place. A file write
 * needs `edit`, a post `comment` or `edit`.
 *
 * Positive recognition only. The registry file is DATA, so a stored grant can
 * name a level this process cannot read, and a damaged grant names none at
 * all — reading either as writable is the one direction this must never fail.
 *
 * An ended share is a frozen local copy: the submit route is gone, so a write
 * admitted here would land durably and never reach the granter. A copy left
 * from a membership is one too. A share's level belongs to the account that
 * received it, so another account signed in takes no write at any place
 * (`ShareViewWriter`).
 */
export function shareViewWriteLevel(
  scope: ShareViewWriteScope,
  place: ShareViewWritePlace,
): ShareAccess | null {
  if (!takesWrites(scope)) return null;
  if (place === "somewhere") return scope.access;
  if ("group" in place) return scope.levelInGroup ? scope.levelInGroup(place.group) : scope.access;
  if ("path" in place) return scope.levelAt ? scope.levelAt(place.path) : scope.access;
  return scope.levelIn ? scope.levelIn(place.folder) : scope.access;
}

const takesWrites = (scope: ShareViewWriteScope) =>
  !scope.ended && scope.membership !== true && scope.writer !== "other";

/** Whether a share view takes the recipient's posts anywhere. */
export function shareViewTakesPosts(scope: ShareViewWriteScope): boolean {
  if (!takesWrites(scope)) return false;
  const somewhere = shareViewWriteLevel(scope, "somewhere");
  return (
    somewhere === "comment" ||
    somewhere === "edit" ||
    (scope.postsInSomeGroup ?? (scope.access === "comment" || scope.access === "edit"))
  );
}

/**
 * Which create and import actions a workspace offers, given the share view it
 * is, or null for an ordinary workspace. The Explorer menu and the command
 * rows both ask this, so neither offers an action its handler refuses.
 */
export function workspaceCreateOffers(shareView: ShareViewWriteScope | null): {
  write: boolean;
  folder: boolean;
  collection: boolean;
} {
  // Create, rename, delete and import: everywhere in an ordinary workspace,
  // and in a share view where some folder takes Edit. Each handler asks again
  // at its own path.
  const write = shareView === null || shareViewWriteLevel(shareView, "somewhere") === "edit";
  return {
    write,
    // The engine has no folder object, so an empty folder is nothing a share
    // view could send. `ShareViewFiles` therefore exposes no empty-folder
    // operation.
    folder: shareView === null,
    // A document Collection is a folder with a schema file. A share view that
    // takes writes can make one: the schema file is the Collection's first
    // file, and the folder comes with it (ADR 0013).
    collection: write,
  };
}

/**
 * The share view a registry marker describes, or null for an ordinary
 * workspace. `main`'s `sharedViewOf` is one line over this.
 *
 * PRESENCE decides whether it is a share view. The level comes only from an
 * intact marker: one that lost its share id or recipient is damaged, names no
 * level, and so offers and admits no write. `credentials` are the account
 * signed in now, or null.
 */
export function shareViewWriteScopeOf(
  shareView: unknown,
  credentials: { userId: string; relayUrl?: string } | null,
): (ShareViewWriteScope & { granterEmail: string | null }) | null {
  if (!shareViewIsPresent(shareView)) return null;
  const marker = isRecord(shareView) ? shareView : {};
  const membership = recordedShareSelector(marker.grantedSelector)?.wholeWorkspace === true;
  const ended = marker.ended === true;
  return {
    granterEmail: shareViewGranterEmail(marker),
    ...writeScopeOfLevels(shareViewLevels(marker), ended),
    membership,
    ...(!ended && shareViewIdentityIsIntact(marker)
      ? { writer: shareViewWriterOf(marker, credentials) }
      : {}),
  };
}

/** The write scope some levels give, for a caller that holds the levels. */
export function writeScopeOfLevels(levels: ShareViewLevels, ended: boolean): ShareViewWriteScope {
  return {
    access: levels.highest,
    levelAt: levels.at,
    levelIn: levels.in,
    levelInGroup: levels.group,
    postsInSomeGroup: levels.postsInSomeGroup,
    ended,
  };
}

/**
 * Why an ordinary workspace write handler must refuse, or null when it may
 * run. `main`'s `assertWritableWorkspace` is one line over this.
 *
 * PRESENCE, at every level. The handlers this guards write workspace state
 * outside the received-share file owner — assets, database edits, settings,
 * and similar disk-backed surfaces. A raw-disk write into a
 * shared view would leave the projection describing content no moment states,
 * so nothing the recipient could ever send, and the next pull would overwrite
 * it.
 *
 * File changes admitted by an edit grant do not come through here. They route
 * to the engine through `ShareViewFiles.change`, which asks
 * `shareViewWriteLevel` at the seam that would otherwise write.
 * Widening this rule to the same level would open every guarded handler with
 * it.
 *
 * The input is the registry marker, and it is read for presence alone. The
 * level is deliberately not consulted: a rule that cannot see the level
 * cannot be widened by one.
 */
export function workspaceWriteRefusal(shareView: unknown): string | null {
  // PRESENCE, not truthiness. A stored `shareView: null` is a share view
  // whose marker lost its value, not a workspace that never had one, and
  // `?? null` read the two as the same thing — which made someone else's
  // files writable here. Only an absent field is an ordinary
  // workspace; anything else stays refused, readable marker or not.
  if (!shareViewIsPresent(shareView)) return null;
  const granter = shareViewGranterEmail(shareView) ?? "the person who shared it";
  return `This is a shared view. Ask ${granter} for changes.`;
}
