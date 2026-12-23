import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { isChatShareAccessValue, type ChatShareAccess } from "@dohc/security-contract/share-grant";
import {
  MAX_SHARE_PATHS,
  MAX_SHARE_PATH_CHARS,
  isShareablePathList,
  MAX_SHARE_VERSION_ID_CHARS,
  SHARE_ACCESS_VALUES,
  type ShareAccess,
  isShareAccessValue,
  isValidShareVersionId,
  prepareSharePath,
  SHARED_COLLECTION_DEFINITION,
  shareCoversLinkPath,
  sharedCollectionLevel,
  sharedCollectionOf,
  visibleSharePath,
} from "@dohc/security-contract/share-selector";
import {
  projectChatFileLinks,
  withholdChatFileLinks,
} from "@dohc/workspace-contracts/chat-mentions";
import { createAccountlessPathProjection } from "./accountlessPathProjection";
import { meetsEnginePathBounds, validateUserWritePath } from "@dohc/workspace-core";
import { asRecord } from "@dohc/workspace-core";
import { SHA256_HEX_PATTERN } from "@dohc/security-contract/wire-patterns";
import { canvasListFolderOf, inCanvasFolder, isCanvasLayoutPath } from "./canvasPaths";
import { RELAY_ERRORS } from "./errors";
import { pathCollisionKey } from "./pathCollisionKey";
import {
  GENERAL_CHANNEL_WIRE_ID,
  agentIdForChannelWireId,
  isFixedChatChannelId,
} from "@dohc/security-contract/chat-wire-ids";
import { PERSONAL_AGENT_ID_PREFIX } from "./relayLogInputs";
import {
  workspaceFileReach,
  workspaceGroupReach,
  workspaceGroupReachable,
  type StoredWorkspaceShareSelector,
  type WorkspaceShareSelector,
} from "./workspaceReach";
import type { SharedCollections } from "./storage/sharedCollections";
export type { StoredWorkspaceShareSelector, WorkspaceShareSelector };

// Share grants: the server-side filter that decides which replicated ops (and
// which blobs) a share recipient may see. This module is the security
// boundary for external shares. Everything here fails closed.
//
// A share's read side is a live-follow view. The recipient re-uses the relay's
// since-cursor log fetch with this filter applied server-side, so a granter's
// later edits to shared paths reach the recipient on refresh, and nothing
// outside the selector ever crosses the wire. Live-follow reuses the whole
// sync pipeline (cursoring, blobs, idempotent re-fetch) instead of a parallel
// snapshot format.
//
// A recipient's writes are separate decisions, each with its own allowlist:
// chat appends (`filterOpForShareAppend`), proposed file changes
// (`filterProposedChangeForShare`), and direct Collection writes
// (`filterCollectionWriteForShare`).
//
// The relay normally treats op payloads as opaque. Shares deliberately relax
// that in one direction: the filter may read well-known path/hash/version
// fields to decide inclusion, and may redact one field (version.create's
// forkSnapshots). It still never interprets content, and any op kind or
// payload shape it does not positively recognize is excluded.

export { MAX_SHARE_PATHS, MAX_SHARE_PATH_CHARS };

export const MAX_CHANNEL_WIRE_ID_CHARS = 256;

export const MAIN_VERSION_ID = "main";

export interface StoredShareSelector {
  // Normalized workspace-relative paths. A path selects itself and, as a
  // prefix, everything beneath it ("docs" selects "docs/a.md"). Empty means
  // "every tracked path" and is only valid for version shares.
  paths: string[];
  // null = live-follow of the main version; otherwise the shared version id.
  versionId: string | null;
}

export interface PathShareSelector extends StoredShareSelector {
  access: ShareAccess;
  // A workspace member's file reach (`workspaceFileReach`). Never stored.
  wholeWorkspace?: true;
  levelAt?: (path: string) => ShareAccess | null;
  // The Document Collections a canvas share includes. Never stored in the
  // selector: only share authorization adds them, for a person the owner named.
  collections?: SharedCollections;
}

export interface WorkspaceFileSelector extends StoredShareSelector {
  // The member's reach, for the object checks only. The filter drops it once
  // it has judged an op's object, so the rest of the filter judges paths alone.
  reach?: import("./storage/memberReach").MemberReach;
  wholeWorkspace: true;
  levelAt(path: string): ShareAccess | null;
}

export type ShareSelector = PathShareSelector | WorkspaceFileSelector;

export function pathLevel(selector: ShareSelector, path: string): ShareAccess | null {
  if (visibleSharePath(selector, path) === null) return null;
  return selector.levelAt ? selector.levelAt(path) : "access" in selector ? selector.access : null;
}

// Shared channels: a bidirectional chat grant. Unlike the
// path/version selector above, a chat share scopes a whole
// channel (its channel/thread/message/reaction ops, nothing else) and — when
// access is "read-write" — lets the member append channel-scoped chat ops via
// the member append route. "read-only" is the broadcast/announcements opt-in:
// the member replays the channel but every inbound append is refused.
export interface StoredChatChannelShareSelector {
  kind: "chat";
  // The channel's cross-machine wire identity (chat_channel_wire_ids in the
  // engine; `wireId` on chat.channel.create). Never a local channel id or
  // slug — those differ per machine.
  channelWireId: string;
}

export interface ChatChannelShareSelector extends StoredChatChannelShareSelector {
  access: ChatShareAccess;
}

// One share for a group: its chat channel and its folder together. The
// chat half scopes like a chat grant; the file half scopes like a
// path grant on the folder. Access is the chat vocabulary; the file side
// reads read-write as edit and read-only as view.
export interface StoredGroupShareSelector {
  kind: "group";
  channelWireId: string;
  paths: string[];
  versionId: null;
}

export interface GroupShareSelector extends StoredGroupShareSelector {
  access: ChatShareAccess;
  // The list folders a share of a canvas leaves out (`effectiveShareSelector`).
  leavesOut?: (path: string) => boolean;
}

export type AnyShareSelector =
  | ShareSelector
  | ChatChannelShareSelector
  | GroupShareSelector
  | WorkspaceShareSelector;
export type StoredAnyShareSelector =
  | StoredShareSelector
  | StoredChatChannelShareSelector
  | StoredGroupShareSelector
  | StoredWorkspaceShareSelector;

/** Whether a stored selector and a grant's access form a readable share. */
export function storedSelectorReadable(selector: StoredAnyShareSelector, access: unknown): boolean {
  return "kind" in selector && selector.kind !== "workspace"
    ? isChatShareAccessValue(access)
    : isShareAccessValue(access);
}

/**
 * The workspace's list folders inside canvas folders, read when a path is
 * first judged: `() => storage.canvasListFolders(workspaceId)`. `"covered"`
 * keeps them covered, only for owner-side checks that judge no path or that
 * pause or refuse more by covering more.
 */
export type CanvasListFolders = (() => readonly string[]) | "covered";

// A share whose paths reach into a canvas folder leaves out every list folder
// inside it, whether or not the owner includes the list. Lists come along only
// as Collection operation grants (ADR 0023).
function listsLeftOut(
  paths: readonly string[],
  lists: CanvasListFolders,
): ((path: string) => boolean) | null {
  if (lists === "covered" || !paths.some(inCanvasFolder)) return null;
  let folders: string[] | undefined;
  return (path) => {
    folders ??= lists().map(pathCollisionKey);
    const key = pathCollisionKey(path);
    return folders.some((folder) => key === folder || key.startsWith(`${folder}/`));
  };
}

// The `levelAt` of each selector that leaves canvas lists out. A spread copy
// of the selector keeps its function, so it stays known.
const LEAVES_OUT_LISTS = new WeakSet<(path: string) => ShareAccess | null>();
function levelLeavingOut(
  leavesOut: (path: string) => boolean,
  access: ShareAccess,
): (path: string) => ShareAccess | null {
  const levelAt = (path: string) => (leavesOut(path) ? null : access);
  LEAVES_OUT_LISTS.add(levelAt);
  return levelAt;
}

// Whether a selector leaves canvas list folders out, so storage can skip their
// rows before a lookup's limit. The share filter still judges each row.
export function leavesOutCanvasLists(selector: ShareSelector): boolean {
  return selector.levelAt !== undefined && LEAVES_OUT_LISTS.has(selector.levelAt);
}

// Whether a share leaves `path` out as a canvas list folder below `granted`.
// A grant of a path inside a canvas leaves out every list folder in it, so a
// grant of the list folder itself serves nothing. This still counts it as
// reaching the list, on purpose: a pause check fails closed.
export function leavesOutBelow(selector: ShareSelector, granted: string, path: string): boolean {
  return (
    leavesOutCanvasLists(selector) &&
    selector.levelAt!(path) === null &&
    selector.levelAt!(granted) !== null
  );
}

// A recipient whose share leaves canvas lists out can't start one either: a
// list marker would take its folder out of their own share.
function startsLeftOutList(selector: ShareSelector, path: string): boolean {
  return leavesOutCanvasLists(selector) && canvasListFolderOf(path) !== null;
}

// A workspace share's selector needs the member's reach, which only share
// authorization builds (`validateCurrentShareGrant`), so it is never one of these.
export function effectiveShareSelector(
  lists: CanvasListFolders,
  selector: StoredAnyShareSelector,
  access: unknown,
  collections?: SharedCollections | null,
): Exclude<AnyShareSelector, WorkspaceShareSelector> | null {
  if ("kind" in selector) {
    if (selector.kind === "workspace" || !isChatShareAccessValue(access)) return null;
    if (selector.kind === "chat") return { ...selector, access };
    const leavesOut = listsLeftOut(selector.paths, lists);
    return { ...selector, access, ...(leavesOut ? { leavesOut } : {}) };
  }
  if (!isShareAccessValue(access)) return null;
  const leavesOut = listsLeftOut(selector.paths, lists);
  if (collections && selector.versionId === null)
    return withCollections(selector, access, collections, leavesOut ?? (() => false));
  return {
    ...selector,
    access,
    ...(leavesOut ? { levelAt: levelLeavingOut(leavesOut, access) } : {}),
  };
}

// A canvas share with its Document Collections: each list's records and
// definition by their own rule, then the canvas by its own. `paths` names the
// lists it still reaches, so every path check starts from both.
function withCollections(
  canvas: StoredShareSelector,
  access: ShareAccess,
  collections: SharedCollections,
  leavesOut: (path: string) => boolean,
): PathShareSelector {
  const canvasLevel = levelLeavingOut(leavesOut, access);
  const levelAt = (path: string) =>
    sharedCollectionLevel(collections.active, path, access) ??
    (outsideSharePaths(canvas, path) ? null : canvasLevel(path));
  LEAVES_OUT_LISTS.add(levelAt);
  return {
    paths: [...canvas.paths, ...collections.active],
    versionId: null,
    access,
    levelAt,
    collections,
  };
}

/** The folders the owner chose: the canvas's own, and every list, ended or not. */
export function statedShareScope(selector: AnyShareSelector): object {
  if (!("collections" in selector) || !selector.collections) return selector;
  const { active, paths } = selector.collections;
  return {
    ...selector,
    paths: selector.paths.filter((path) => !active.includes(path)),
    collections: paths,
  };
}

/** Whether `path` is a record, or the definition, of a list this canvas share still includes. */
export function inSharedCollection(selector: AnyShareSelector, path: string): boolean {
  const collections = "collections" in selector ? selector.collections : undefined;
  return !!collections && sharedCollectionOf(collections.active, path) !== null;
}

export function isWorkspaceSelector(
  selector: AnyShareSelector,
): selector is WorkspaceShareSelector {
  return "kind" in selector && (selector as { kind?: unknown }).kind === "workspace";
}

export function isGroupSelector(selector: AnyShareSelector): selector is GroupShareSelector {
  return "kind" in selector && (selector as { kind?: unknown }).kind === "group";
}

// A group is a grant on an ordinary channel and its folder. It serves only
// while the owner's log names that channel as one: a direct message has no
// folder, and a grant minted before the log named the channel must not
// follow it into one. Every path that opens a group's half asks this first.
export function groupChannelIsOrdinary(
  selector: GroupShareSelector,
  chat: Pick<ChatShareThreadResolver, "channelKind"> | undefined,
): boolean {
  return chat?.channelKind(selector.channelWireId) === "channel";
}

export function chatHalfOfGroup(selector: GroupShareSelector): ChatChannelShareSelector {
  return { kind: "chat", channelWireId: selector.channelWireId, access: selector.access };
}

// The file half of a group grant. read-write edits the folder; read-only
// views it.
export function fileHalfOfGroup(selector: GroupShareSelector): PathShareSelector {
  const access = selector.access === "read-write" ? "edit" : "view";
  const leavesOut = selector.leavesOut;
  return {
    paths: selector.paths,
    versionId: null,
    access,
    ...(leavesOut ? { levelAt: levelLeavingOut(leavesOut, access) } : {}),
  };
}

// The levels a link on this share can hold, lowest first. A Group link holds
// the Group's levels and a file link the file levels; neither takes the
// other's. A chat-only share has no links.
const GROUP_LINK_ACCESS_LEVELS: readonly ChatShareAccess[] = ["read-only", "read-write"];
export function linkAccessLevels(selector: StoredAnyShareSelector | null): readonly string[] {
  if (!selector) return [];
  if (!("kind" in selector)) return SHARE_ACCESS_VALUES;
  // A workspace share reaches people in the workspace, never a share link.
  return selector.kind === "group" ? GROUP_LINK_ACCESS_LEVELS : [];
}

// A selector with a file side: a path grant, a group's folder, or the
// whole workspace.
export function fileSideOf(selector: AnyShareSelector): ShareSelector | null {
  if (isGroupSelector(selector)) return fileHalfOfGroup(selector);
  if (isWorkspaceSelector(selector)) return workspaceFileReach(selector);
  return isChatChannelSelector(selector) ? null : selector;
}

// A selector with ONE chat side: a chat grant, or a group's channel. A
// workspace share reaches many Groups; `chatSideFor` answers for one.
export function chatSideOf(selector: AnyShareSelector): ChatChannelShareSelector | null {
  if (isGroupSelector(selector)) return chatHalfOfGroup(selector);
  return isChatChannelSelector(selector) ? selector : null;
}

// The chat side for one named channel: the selector's own channel, or, for a
// workspace share, the channel when it is a Group the share reaches.
export function chatSideFor(
  selector: AnyShareSelector,
  channelWireId: string,
  chat: Pick<ChatShareThreadResolver, "channelKind"> | undefined,
): ChatChannelShareSelector | null {
  if (isWorkspaceSelector(selector)) return workspaceGroupReach(selector, channelWireId, chat);
  const side = chatSideOf(selector);
  return side && side.channelWireId === channelWireId ? side : null;
}

export type ChatShareChannelKind = "channel" | "dm" | "agent";

import type { ThreadFileBinding } from "./storage";
export type { ThreadFileBinding };

// How the file-chat branch answers "which file is this thread
// about, and where is that file now?" from the workspace OWNER's log. Both
// lookups are tri-state and every non-string answer denies.
export interface ShareFileChatResolver {
  // The file bound by the earliest chat.thread.create for this threadId.
  // undefined = no create in the log; null = an authoritative create exists
  // and binds the thread to no file (a channel thread, or a malformed one).
  threadFileBinding(threadId: string): ThreadFileBinding | null | undefined;
  // The path of the latest moment.append for this object. undefined = the
  // relay has never seen the object; null = its latest moment deleted it.
  objectCurrentPath(objectId: string): string | null | undefined;
  // The object sitting at this path right now, or undefined when none does.
  // The reverse of the lookup above, and the liveness proof a path binding
  // needs: a thread bound by path must not outlive the file it names.
  objectIdAtPath(path: string): string | undefined;
}

// How the chat branch resolves channel and thread ownership from the
// workspace owner's append-only log. Both lookups use the earliest matching
// create op, mirroring the engine's insert-if-absent apply semantics: a later
// forged create can never change a channel's kind or re-bind a thread.
export interface ChatShareThreadResolver extends ShareFileChatResolver {
  // The kind claimed by the earliest chat.channel.create op for this wire id,
  // undefined when no create exists yet, or null when an authoritative create
  // exists but is malformed/unshareable.
  channelKind(channelWireId: string): ChatShareChannelKind | null | undefined;
  // The channelWireId claimed by the earliest chat.thread.create op for this
  // threadId. undefined means no create exists yet; null means an authoritative
  // create exists but has no shareable channel binding (for example, a
  // file-linked thread). Keeping those states distinct prevents a later batch
  // from treating a private thread as new and re-binding it into a share.
  threadChannelWireId(threadId: string): string | null | undefined;
  // Whether the relay deleted this message. A deleted message's attachments
  // are withheld, as its copies drop them.
  messageDeleted(threadId: string, messageId: string): boolean;
}

export function isChatChannelSelector(
  selector: AnyShareSelector,
): selector is ChatChannelShareSelector {
  return "kind" in selector && (selector as { kind?: unknown }).kind === "chat";
}

export function isLiveEditShareSelector(
  selector: AnyShareSelector,
): selector is ShareSelector | WorkspaceShareSelector {
  // A workspace share at Edit opens every document its file reach covers;
  // the caller checks the path with `fileSideOf`.
  if (isWorkspaceSelector(selector)) return selector.reach.hasLevel("edit");
  if ("kind" in selector) return false;
  return (
    (!("access" in selector) || selector.access === "edit") &&
    selector.versionId === null &&
    selector.paths.length > 0
  );
}

// A file side that names files: its paths, or the whole workspace. A version
// share with no paths names none.
export function namesFiles(selector: ShareSelector): boolean {
  return selector.paths.length > 0 || selector.wholeWorkspace === true;
}

// A file side a recipient comments through: one that names files on main.
// Comments are about the live files, so a share of one version takes none.
// The desktop and the engine apply the same rule to a received share.
export function takesFileComments(selector: ShareSelector): boolean {
  return namesFiles(selector) && selector.versionId === null;
}

// A file side a recipient proposes changes through: one that names files on
// main. A share of one version is a fixed copy of its files, not a way to
// change the live ones, so it takes no proposed change.
export function takesProposedChanges(selector: ShareSelector): boolean {
  return namesFiles(selector) && selector.versionId === null;
}

export type GroupSelectorValidation =
  | { ok: true; selector: StoredGroupShareSelector }
  | {
      ok: false;
      code:
        | typeof RELAY_ERRORS.invalid_chat.code
        | typeof RELAY_ERRORS.invalid_path.code
        | typeof RELAY_ERRORS.secret_path.code
        | typeof RELAY_ERRORS.too_many_paths.code
        | typeof RELAY_ERRORS.invalid_version.code
        | typeof RELAY_ERRORS.empty_selector.code;
      message: string;
    };

// A group grant names its channel and its folder. Both halves pass their
// own validator; the folder is one path, live, never a version.
export function validateGroupShareSelector(
  input: { channelWireId?: unknown; paths?: unknown },
  chat?: Pick<ChatShareThreadResolver, "channelKind"> & {
    channelFolderPath?(wireId: string): string | null | undefined;
  },
): GroupSelectorValidation {
  const channel = validateChatChannelShareSelector({ channelWireId: input.channelWireId }, chat);
  if (!channel.ok) return channel;
  // A group grants a folder, so at creation its channel must be one the
  // owner's log already names as an ordinary channel. An unknown wire could
  // later be created as a direct message and carry the folder grant with it.
  // A stored selector is re-read without a resolver; the read filter's own
  // kind gate covers it then.
  if (chat) {
    const kind = chat.channelKind(channel.selector.channelWireId);
    if (kind === undefined) {
      return {
        ok: false,
        code: RELAY_ERRORS.invalid_chat.code,
        message: "The relay has not received this group yet. Try again after it syncs.",
      };
    }
    if (kind !== "channel") {
      return {
        ok: false,
        code: RELAY_ERRORS.invalid_chat.code,
        message: "A direct message has no folder to share.",
      };
    }
  }
  const files = validateShareSelector({ paths: input.paths, versionId: null });
  if (!files.ok) return files;
  if (files.selector.paths.length === 0) {
    return {
      ok: false,
      code: RELAY_ERRORS.empty_selector.code,
      message: "a group share names its folder",
    };
  }
  if (
    chat &&
    (!Array.isArray(input.paths) ||
      input.paths.length !== 1 ||
      input.paths[0] !== chat.channelFolderPath?.(channel.selector.channelWireId))
  ) {
    return {
      ok: false,
      code: RELAY_ERRORS.invalid_path.code,
      message: "a group shares exactly its folder",
    };
  }
  return {
    ok: true,
    selector: {
      kind: "group",
      channelWireId: channel.selector.channelWireId,
      paths: files.selector.paths,
      versionId: null,
    },
  };
}

export type ChatChannelSelectorValidation =
  | { ok: true; selector: StoredChatChannelShareSelector }
  | {
      ok: false;
      code: typeof RELAY_ERRORS.invalid_chat.code;
      message: string;
    };

export type ChatShareAccessValidation =
  | { ok: true; access: ChatShareAccess }
  | {
      ok: false;
      code: typeof RELAY_ERRORS.invalid_access.code;
      message: string;
    };

export function validateChatShareAccess(value: unknown): ChatShareAccessValidation {
  const access = value ?? "read-write";
  return isChatShareAccessValue(access)
    ? { ok: true, access }
    : {
        ok: false,
        code: RELAY_ERRORS.invalid_access.code,
        message: 'access must be "read-write" or "read-only"',
      };
}

export function validateChatChannelShareSelector(
  input: {
    channelWireId?: unknown;
  },
  chat?: Pick<ChatShareThreadResolver, "channelKind">,
): ChatChannelSelectorValidation {
  const wireId = input.channelWireId;
  if (
    typeof wireId !== "string" ||
    wireId.length === 0 ||
    wireId.trim() !== wireId ||
    wireId.length > MAX_CHANNEL_WIRE_ID_CHARS
  ) {
    return {
      ok: false,
      code: RELAY_ERRORS.invalid_chat.code,
      message: "channelWireId must be a non-empty trimmed string",
    };
  }
  // The request carries only a wire id; channel kind is trusted exclusively
  // from the owner's log. Unknown/pre-provisioned wires remain grantable for
  // the existing create-before-sync flow, but a positively identified agent
  // channel is never eligible for the per-recipient share lane.
  // The general channel is every workspace's personal channel, minted with
  // the same wire id everywhere, so a share of it would merge strangers'
  // personal chats. The desktop refuses it too; the relay is the authority.
  if (wireId === GENERAL_CHANNEL_WIRE_ID) {
    return {
      ok: false,
      code: RELAY_ERRORS.invalid_chat.code,
      message: "the general group is personal to each workspace",
    };
  }
  const resolvedKind = chat?.channelKind(wireId);
  if (resolvedKind === "agent") {
    return {
      ok: false,
      code: RELAY_ERRORS.invalid_chat.code,
      message: "agent chats cannot be shared",
    };
  }
  if (resolvedKind === null) {
    return {
      ok: false,
      code: RELAY_ERRORS.invalid_chat.code,
      message: "chat is not shareable",
    };
  }
  return { ok: true, selector: { kind: "chat", channelWireId: wireId } };
}

export type ShareSelectorValidation =
  | { ok: true; selector: StoredShareSelector }
  | {
      ok: false;
      code:
        | typeof RELAY_ERRORS.empty_selector.code
        | typeof RELAY_ERRORS.too_many_paths.code
        | typeof RELAY_ERRORS.invalid_path.code
        | typeof RELAY_ERRORS.secret_path.code
        | typeof RELAY_ERRORS.invalid_version.code;
      message: string;
    };

export type FileShareAccessValidation =
  | { ok: true; access: ShareAccess }
  | {
      ok: false;
      code: typeof RELAY_ERRORS.invalid_access.code;
      message: string;
    };

export function validateFileShareAccess(value: unknown): FileShareAccessValidation {
  return isShareAccessValue(value)
    ? { ok: true, access: value }
    : {
        ok: false,
        code: RELAY_ERRORS.invalid_access.code,
        message: 'access must be "view", "comment", or "edit"',
      };
}

// Grant-time gate #1 for secrets: selector paths must classify as engine
// "tracked" — secret-classified paths (the .env family, however encoded) are
// refused outright at grant time, and traversal/absolute/reserved paths are
// refused by the same classifier's underlying validation. Gate #2 is the
// per-op defensive filter below; both are tested independently.
export function validateShareSelector(input: {
  paths?: unknown;
  versionId?: unknown;
}): ShareSelectorValidation {
  const rawPaths = input.paths ?? [];
  if (!Array.isArray(rawPaths)) {
    return {
      ok: false,
      code: RELAY_ERRORS.invalid_path.code,
      message: "paths must be an array",
    };
  }
  if (rawPaths.length > MAX_SHARE_PATHS) {
    return {
      ok: false,
      code: RELAY_ERRORS.too_many_paths.code,
      message: `a share can select at most ${MAX_SHARE_PATHS} paths`,
    };
  }
  const paths: string[] = [];
  for (const raw of rawPaths) {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_SHARE_PATH_CHARS) {
      return {
        ok: false,
        code: RELAY_ERRORS.invalid_path.code,
        message: "each path must be a non-empty string",
      };
    }
    const validated = validateUserWritePath(raw);
    if (!validated.ok) {
      return {
        ok: false,
        code: RELAY_ERRORS.invalid_path.code,
        message: "a selected path is not a valid workspace path",
      };
    }
    const classification = classifyEngineFilePath(validated.normalized);
    if (classification.kind === "secret") {
      return {
        ok: false,
        code: RELAY_ERRORS.secret_path.code,
        message: "secret files cannot be shared",
      };
    }
    if (classification.kind !== "tracked") {
      return {
        ok: false,
        code: RELAY_ERRORS.invalid_path.code,
        message: "a selected path is not shareable",
      };
    }
    paths.push(validated.normalized);
  }
  let versionId: string | null = null;
  if (input.versionId !== undefined && input.versionId !== null) {
    // One rule, one place: `isValidShareVersionId` is the same check every
    // recipient surface re-applies when it reads a selector back.
    if (!isValidShareVersionId(input.versionId)) {
      return {
        ok: false,
        code: RELAY_ERRORS.invalid_version.code,
        // The unit is UTF-16 code units, because that is what the rule
        // measures (`String.length`). Saying "characters" misreports an
        // astral id by half, and the recipient's twin refusal
        // (`crates/dohc-engine-sync/src/error.rs`,
        // `SyncError::ShareVersionUnusable`) names the same unit — and the
        // observed length with it, so 129 and 10,000 do not read alike.
        message: `versionId must be a non-empty trimmed string of at most ${MAX_SHARE_VERSION_ID_CHARS} UTF-16 code units${
          typeof input.versionId === "string" ? `; this one is ${input.versionId.length}` : ""
        }`,
      };
    }
    versionId = input.versionId;
  }
  if (paths.length === 0 && versionId === null) {
    return {
      ok: false,
      code: RELAY_ERRORS.empty_selector.code,
      message: "a share must select at least one path or a version",
    };
  }
  const deduped = [...new Set(paths)].sort();
  return { ok: true, selector: { paths: deduped, versionId } };
}

const SHAREABLE_SELECTORS_KEPT = 1024;
const shareableSelectors = new Set<string>();
function shareablePathsOf(selectorJson: string, paths: readonly unknown[]): boolean {
  if (shareableSelectors.has(selectorJson)) return true;
  if (!isShareablePathList(paths)) return false;
  if (shareableSelectors.size >= SHAREABLE_SELECTORS_KEPT) shareableSelectors.clear();
  shareableSelectors.add(selectorJson);
  return true;
}

export function parseStoredShareSelectorJson(selectorJson: string): StoredShareSelector | null {
  try {
    const parsed = JSON.parse(selectorJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed as {
      kind?: unknown;
      paths?: unknown;
      versionId?: unknown;
      access?: unknown;
    };
    if (candidate.kind !== undefined) return null;
    if (candidate.access !== undefined) return null;
    if (!Array.isArray(candidate.paths)) return null;
    // The same rule every other selector reader applies. This was the last
    // reader on its own check, and a laxer reader than the writer accepts
    // damage the writer would never have issued: a stored row the desktop
    // refuses must not load here either, or the two ends disagree about what
    // a share grants.
    if (!shareablePathsOf(selectorJson, candidate.paths)) return null;
    // The same version rule as create and as every recipient reader. A
    // stored `""` is not a version this relay could have issued, and it is
    // not harmless: `pathVisibleThroughShare` reads any non-null version on a
    // no-paths selector as "the whole tracked workspace", so a row carrying
    // one grants everything — including presence topics.
    if (candidate.versionId !== null && !isValidShareVersionId(candidate.versionId)) {
      return null;
    }
    return {
      paths: candidate.paths as string[],
      versionId: candidate.versionId as string | null,
    };
  } catch {
    return null;
  }
}

export function parseStoredAnyShareSelectorJson(
  selectorJson: string,
): StoredAnyShareSelector | null {
  try {
    const parsed = JSON.parse(selectorJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if ((parsed as { kind?: unknown }).kind === "chat") {
      if ((parsed as { access?: unknown }).access !== undefined) return null;
      const validation = validateChatChannelShareSelector(parsed as { channelWireId?: unknown });
      return validation.ok ? validation.selector : null;
    }
    if ((parsed as { kind?: unknown }).kind === "workspace") {
      return Object.keys(parsed).length === 1 ? { kind: "workspace" } : null;
    }
    if ((parsed as { kind?: unknown }).kind === "group") {
      if ((parsed as { access?: unknown }).access !== undefined) return null;
      if ((parsed as { versionId?: unknown }).versionId !== null) return null;
      const validation = validateGroupShareSelector(
        parsed as { channelWireId?: unknown; paths?: unknown },
      );
      return validation.ok ? validation.selector : null;
    }
  } catch {
    return null;
  }
  return parseStoredShareSelectorJson(selectorJson);
}

// Gate #2 for secrets (and gate #1 for everything else): a path is visible
// through a share only when it is canonical, inside the selector, and
// classified engine-tracked right now. The current-state fold rejects path
// aliases, so replay must reject the same rows instead of serving a spelling
// the current endpoint will never contain.
export function pathVisibleThroughShare(selector: ShareSelector, path: string): boolean {
  const visible = visibleSharePath(selector, path);
  return visible !== null && visible === path;
}

// Whether a share that names its paths can never show `path`, by the same
// prefix match `visibleSharePath` ends with. It only rules paths out, before
// the costly path validation: a path it keeps may still be hidden.
export function outsideSharePaths(selector: Pick<ShareSelector, "paths">, path: string): boolean {
  return (
    selector.paths.length > 0 &&
    !selector.paths.some((granted) => path === granted || path.startsWith(`${granted}/`))
  );
}

function isCanonicalSharePath(path: string): boolean {
  const validated = validateUserWritePath(path);
  return validated.ok && validated.normalized === path;
}

// The one version a path/version share exposes, and the rule both sides
// state: a served op must name exactly this version — the selector's
// `versionId`, or `main` when the selector names none. A descendant, a fork,
// or any other lineage is not admitted, on either side. The recipient runs the
// same equality against the selector it recorded when it accepted the share
// (`crates/dohc-engine-sync/src/share.rs`, `enforce_share_view_boundary`).
export function targetVersionId(selector: Pick<ShareSelector, "versionId">): string {
  return selector.versionId ?? MAIN_VERSION_ID;
}

// The presence-topic prefix for a chat thread (a thread is a sub-conversation
// of a channel). The renderer sends `chat:thread:<threadId>` for a thread view;
// the bare channel wire id remains the channel-level topic.
export const CHAT_THREAD_TOPIC_PREFIX = "chat:thread:";

// Parses the threadId out of a `chat:thread:<threadId>` presence topic. Returns
// null for anything that is not exactly that prefix followed by a non-empty
// threadId. Defensive: a NUL would be a presenceScopeKey separator, so a
// threadId carrying one is rejected outright (the topic parser already refuses
// control characters, but the gate must fail closed on its own). No other shape
// is a thread topic — a bare wire id, a path, or a malformed `chat:thread:`
// (empty tail) all return null.
export function parseChatThreadTopic(topic: string): string | null {
  if (typeof topic !== "string" || !topic.startsWith(CHAT_THREAD_TOPIC_PREFIX)) return null;
  const threadId = topic.slice(CHAT_THREAD_TOPIC_PREFIX.length);
  if (threadId.length === 0 || threadId.includes("\u0000")) return null;
  return threadId;
}

// Presence gate: whether a share recipient may join the ephemeral
// awareness scope for `topic`. Fail-closed and reuses the same visibility
// check the durable filter uses, so presence can never fan out to a scope the
// share does not already expose. For a path/version selector a topic is a
// workspace-relative path (doc co-presence on a shared file). For a chat
// selector two topic shapes are allowed, both scoped to exactly
// the granted channel:
//   - the bare granted channel wire id (channel-level co-presence), and
//   - `chat:thread:<threadId>` for a thread that binds to the granted channel,
//     resolved via the same forge-resistant earliest-binding resolver the
//     durable chat filter uses (`chat.threadChannelWireId`). A thread bound to
//     another channel, an unbound/unknown thread, a forged re-bind, or a
//     malformed `chat:thread:` topic is refused. Without a resolver a thread
//     topic can never be authorized (fail closed).
// Everything the share does not positively expose is refused — a recipient of
// `a.md` cannot subscribe to presence for `b.md`, and a chat member
// cannot subscribe to any other channel's or thread's presence.
export function presenceTopicAllowedForShare(
  selector: AnyShareSelector,
  topic: string,
  chat?: ChatShareThreadResolver,
): boolean {
  if (typeof topic !== "string" || topic.length === 0) return false;
  // Presence topics share one workspace namespace across path and chat routes.
  // Close cross-selector collisions: even a path share whose selected path is
  // byte-equal to an agent wire/thread topic must never enter that owner-only
  // presence scope. Server share routes always provide this owner-log resolver.
  if (chat) {
    const topicThreadId = parseChatThreadTopic(topic);
    if (topicThreadId !== null) {
      const topicChannelWireId = chat.threadChannelWireId(topicThreadId);
      if (
        typeof topicChannelWireId === "string" &&
        chat.channelKind(topicChannelWireId) === "agent"
      ) {
        return false;
      }
    } else if (chat.channelKind(topic) === "agent") {
      return false;
    }
  }
  // A workspace share answers a Group's topic through the Group, a thread
  // topic through its Group or the file it binds to, and a path through its
  // file reach.
  if (isWorkspaceSelector(selector)) {
    if (!chat) return false;
    const files = workspaceFileReach(selector);
    const threadId = parseChatThreadTopic(topic);
    if (threadId !== null) {
      const channel = chat.threadChannelWireId(threadId);
      if (typeof channel === "string") return workspaceGroupReachable(selector, channel, chat);
      if (channel !== null) return false;
      const path = resolvedThreadPath(chat, chat.threadFileBinding(threadId));
      return path !== null && pathVisibleThroughShare(files, path);
    }
    // A topic naming General, an agent's chat, or any created channel answers
    // only through its Group, never through a file of the same name. Agent
    // chat ids are known before their chat reaches the relay.
    if (
      topic === GENERAL_CHANNEL_WIRE_ID ||
      agentIdForChannelWireId(topic) !== null ||
      chat.channelKind(topic) !== undefined
    ) {
      return workspaceGroupReachable(selector, topic, chat);
    }
    return pathVisibleThroughShare(files, topic);
  }
  // A group answers for both of its halves: a chat topic through its
  // channel, a path topic through its folder.
  if (isGroupSelector(selector)) {
    if (!groupChannelIsOrdinary(selector, chat)) return false;
    return (
      presenceTopicAllowedForShare(chatHalfOfGroup(selector), topic, chat) ||
      presenceTopicAllowedForShare(fileHalfOfGroup(selector), topic, chat)
    );
  }
  if (isChatChannelSelector(selector)) {
    // A chat presence scope is shareable only after the owner's log proves a
    // human channel kind. This is the presence backstop for legacy or corrupt
    // grants targeting an owner-only agent channel; no resolver/unknown kind
    // also fails closed.
    if (!chat) return false;
    const channelKind = chat.channelKind(selector.channelWireId);
    if (channelKind !== "channel" && channelKind !== "dm") return false;
    // Thread-shape is decided first, before any bare-wireId equality. A
    // `chat:thread:<threadId>` topic is always routed through the forge-resistant
    // resolver — never admitted by `topic === channelWireId`. Otherwise a crafted
    // grant whose channelWireId literally equals "chat:thread:<foreignThreadId>"
    // would match the bare branch and admit presence for a thread it must not.
    // A thread topic is authorized only when the thread binds (earliest binding)
    // to this selector's granted channel; without a resolver it is refused
    // (fail closed).
    const threadId = parseChatThreadTopic(topic);
    if (threadId !== null) {
      return chat.threadChannelWireId(threadId) === selector.channelWireId;
    }
    // A non-thread-shaped topic is channel-level co-presence: exactly the bare
    // granted channel wire id, nothing else.
    return topic === selector.channelWireId;
  }
  return pathVisibleThroughShare(selector, topic);
}

export type ShareOpDecision =
  | { allowed: false }
  | {
      allowed: true;
      // The explicit payload shape to serve. Chat and moment ops use strict
      // allowlists; version.create redacts forkSnapshots to the selector.
      payload: unknown;
      // Every blob hash this op legitimately exposes to the recipient.
      blobSha256s: string[];
      // A member's rename across the edge of their reach, served as the
      // delete or write they see. Their copy can't tell it from an ordinary
      // one otherwise, and it changes which History they may hold.
      reachMove?: "departure" | "arrival";
    };

function collectString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// Each path once. An edit names its file up to four times, and checking a path is
// most of what a share's log read costs.
function collectReferencedMomentPaths(record: Record<string, unknown>): string[] {
  const { path, payloadBeforePath, payloadAfterPath, beforePath } = record;
  const paths = [path, payloadBeforePath, payloadAfterPath, beforePath].map(collectString);
  return [...new Set(paths)].filter((path) => path !== null);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

// This is the engine-recognized moment shape at the share boundary. It keeps
// the path aliases, content pairs, and operation label on one interpretation
// before replay or blob reachability can consume any of them.
export function hasValidShareMomentShape(record: Record<string, unknown>): boolean {
  const operation = record.operation;
  if (operation !== "write" && operation !== "rename" && operation !== "delete") {
    return false;
  }
  const referencedPaths = collectReferencedMomentPaths(record);
  if (!referencedPaths.every(isCanonicalSharePath)) return false;

  const beforePathRaw = record.payloadBeforePath;
  const beforeShaRaw = record.payloadBeforeBlobSha256;
  const hasBefore =
    (beforePathRaw !== null && beforePathRaw !== undefined) ||
    (beforeShaRaw !== null && beforeShaRaw !== undefined);
  const beforePath = hasBefore ? collectString(beforePathRaw) : null;
  if (hasBefore && (beforePath === null || !isSha256(beforeShaRaw))) {
    return false;
  }
  if (operation === "delete" && beforePath === null) return false;

  const afterPath = collectString(record.payloadAfterPath);
  if (operation === "write" || operation === "rename") {
    if (afterPath === null || !isSha256(record.payloadAfterBlobSha256)) {
      return false;
    }
  }
  const matches = (alias: unknown, expected: string | null) =>
    alias === null || alias === undefined || alias === expected;
  const aliasesMatch =
    matches(record.beforePath, beforePath) &&
    matches(record.path, operation === "delete" ? beforePath : afterPath) &&
    (operation !== "delete" || matches(record.payloadAfterPath, beforePath));
  if (!aliasesMatch) return false;
  return (
    beforePath === null || afterPath === null || beforePath === afterPath || operation === "rename"
  );
}

export function parseShareOpPayloadWithReferencedPaths(
  payloadJson: string,
): { payload: unknown; referencedPaths: string[] } | null {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const record = asRecord(payload);
  const referencedPaths = record ? collectReferencedMomentPaths(record) : [];
  return { payload, referencedPaths };
}

// Rebuilds the served payload from an explicit per-kind allowlist (the same
// posture as the moment.append/version.create branches): a stored payload
// that grows an internal-only field (audit metadata, device ids, ...) must
// never cross the share boundary un-redacted. Absent optional fields stay
// absent.
function pickServed(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const served: Record<string, unknown> = {};
  for (const key of keys) {
    if (record[key] !== undefined) served[key] = record[key];
  }
  return served;
}

// A personal agent's post also names its agent, which only the relay writes.
// Every desktop refuses such a post without it. The ids of agents a desktop
// runs stay on the owner's computers.
function servedChatPayload(
  record: Record<string, unknown>,
  opKind: keyof typeof SERVED_CHAT_FIELDS,
): Record<string, unknown> {
  const served = pickServed(record, SERVED_CHAT_FIELDS[opKind]);
  if (
    (opKind === "chat.message.append" || opKind === "chat.reaction.set") &&
    typeof record.authorAgentId === "string" &&
    record.authorAgentId.startsWith(PERSONAL_AGENT_ID_PREFIX)
  ) {
    served.authorAgentId = record.authorAgentId;
  }
  return served;
}

// The chat branch of the fail-closed share filter. Strict allowlist,
// scoped to exactly the granted channel's wire id:
//   - chat.channel.create for the granted wireId (the join bootstrap);
//   - chat.thread.create carrying the granted channelWireId, provided the
//     log's earliest binding for that threadId (if any) is also the granted
//     channel — a forged re-bind of a foreign thread is excluded;
//   - chat.message.append / chat.reaction.set / chat.decision.set /
//     chat.attachment.add whose thread resolves (earliest binding) to the
//     granted channel.
// Everything else — another channel's ops, file moments, secret ops, agent
// channels, version ops, workspace.init, unknown kinds — falls through to the
// caller's terminal deny. Chat ops are blob-free, so the branch never exposes
// a blob.
function filterChatOpForChannelShare(
  selector: ChatChannelShareSelector,
  opKind: string,
  payload: unknown,
  chat: ChatShareThreadResolver | undefined,
  servesFolder = false,
): ShareOpDecision {
  // No resolver wired = no way to scope by channel = nothing is served.
  if (!chat) return { allowed: false };
  const record = asRecord(payload);
  if (!record) return { allowed: false };
  // Agent channels use the owner's own-device lane only. A syntactically valid
  // or historical grant for one must expose no op. Requiring a positively
  // recognized human kind also makes an absent/malformed kind fail closed.
  const channelKind = chat.channelKind(selector.channelWireId);
  if (channelKind !== "channel" && channelKind !== "dm") return { allowed: false };

  if (opKind === "chat.channel.create") {
    if (collectString(record.wireId) !== selector.channelWireId) return { allowed: false };
    if (record.kind !== channelKind) return { allowed: false };
    return {
      allowed: true,
      // The folder path is the folder half's fact: a group carries it, a
      // chat-only share does not name a folder.
      payload: pickServed(record, [
        "channelId",
        "name",
        "slug",
        "kind",
        "createdAtMs",
        "wireId",
        "type",
        "purpose",
        ...(servesFolder ? ["folderPath"] : []),
      ]),
      blobSha256s: [],
    };
  }

  if (opKind === "chat.thread.create") {
    if (collectString(record.channelWireId) !== selector.channelWireId) {
      return { allowed: false };
    }
    // A channel thread never carries a linked-file owner; an op claiming both
    // is malformed (the engine would refuse it) and is excluded outright.
    if (record.linkedObjectId !== undefined) return { allowed: false };
    const threadId = collectString(record.threadId);
    if (!threadId) return { allowed: false };
    const bound = chat.threadChannelWireId(threadId);
    // undefined = this op IS the first binding (member append path, not yet in
    // the log). Any authoritative existing state — another channel OR a null
    // file-linked binding — must equal the grant or the re-bind is rejected.
    if (bound !== undefined && bound !== selector.channelWireId) return { allowed: false };
    // linkedObjectId/linkedPathHint/linkedAtMs are deliberately not served: a
    // channel thread never carries a linked-file owner (enforced above).
    return {
      allowed: true,
      payload: pickServed(record, [
        "threadId",
        "title",
        "createdAtMs",
        "channelSlug",
        "channelWireId",
        "lane",
      ]),
      blobSha256s: [],
    };
  }

  // The thread-scoped kinds, all scoped the same way and all serving the
  // same allowlists the file branch serves.
  // `hasOwn`, never `in`: `in` walks the prototype chain, so an op kind of
  // "toString" would index a function and throw where a refusal belongs.
  if (Object.hasOwn(SERVED_CHAT_FIELDS, opKind)) {
    const threadId = collectString(record.threadId);
    if (!threadId) return { allowed: false };
    if (chat.threadChannelWireId(threadId) !== selector.channelWireId) {
      return { allowed: false };
    }
    if (attachmentOfDeleted(opKind, record, threadId, chat)) return { allowed: false };
    return {
      allowed: true,
      payload: servedChatPayload(record, opKind as keyof typeof SERVED_CHAT_FIELDS),
      blobSha256s: [],
    };
  }

  return { allowed: false };
}

// The exactly seven chat kinds a file share carries. The list is an
// allowlist and nothing falls through it. `chat.follow.set`,
// `chat.feed.read.set`, and `chat.thread.read.set` are the reader's own state
// and are deliberately absent
// (`crates/dohc-engine-sync/src/share.rs`, the same reason written for the
// channel branch); `chat.channel.create` is a channel's bootstrap and a file
// share has no channel.
// The fields each chat op serves, by kind. Both the channel branch and the
// file branch read these: a redaction list that exists twice is a list that
// gets a field added to one copy.
const SERVED_CHAT_FIELDS = {
  "chat.message.append": [
    "messageId",
    "threadId",
    "authorKind",
    "authorDisplayName",
    "authorOwnerDisplayName",
    "authorUserId",
    "parentMessageId",
    "body",
    "createdAtMs",
    // An automation's chain depth, so a chain stops across computers. The
    // automation and its Collection path never leave the author's computer.
    "chainDepth",
    // What an agent reported about itself: its product, version, and model.
    "authorReported",
    // What an agent reported about its work: a status and a web link.
    "work",
    // A link post's link grant and link principal, which name the link and
    // no account. Every desktop refuses a link post without them. An agent's
    // link post also names its agent connection.
    "linkGrantId",
    "linkPrincipalId",
    "agentConnectionId",
  ],
  "chat.reaction.set": [
    "reactionId",
    "messageId",
    "threadId",
    "emoji",
    "authorId",
    "authorKind",
    "authorDisplayName",
    "state",
    "atMs",
  ],
  "chat.decision.set": [
    "threadId",
    "messageId",
    "state",
    "resolvedByMessageId",
    "atMs",
    "options",
    "optionDetails",
    "chosenOption",
  ],
  "chat.attachment.add": ["attachmentId", "threadId", "messageId", "targetKind", "createdAtMs"],
  // A deleted message's line, which the relay writes at the append's
  // coordinate. Neither digest of the deleted append is ever in the log.
  "chat.message.tombstone": [
    "messageId",
    "threadId",
    "parentMessageId",
    "authorKind",
    "authorDisplayName",
    "authorOwnerDisplayName",
    "authorUserId",
    "createdAtMs",
    "deletedAtMs",
  ],
  "chat.message.delete": ["messageId", "threadId", "deletedAtMs"],
} as const satisfies Record<string, readonly string[]>;

const FILE_CHAT_THREAD_SCOPED_KINDS = [
  "chat.message.append",
  "chat.reaction.set",
  "chat.decision.set",
  "chat.attachment.add",
  "chat.message.tombstone",
  "chat.message.delete",
] as const;

function attachmentOfDeleted(
  opKind: string,
  record: Record<string, unknown>,
  threadId: string,
  chat: ChatShareThreadResolver,
): boolean {
  if (opKind !== "chat.attachment.add") return false;
  const messageId = collectString(record.messageId);
  return messageId !== null && chat.messageDeleted(threadId, messageId);
}

// The binding a `chat.thread.create` payload claims for ITSELF. Exactly one
// shape may be present: an op carrying both is malformed, and reading either
// half of it would let a crafted create bind one thread to two files.
// A channel thread (no file binding at all) is not a shape a FILE share
// carries, so it reads as "no binding" and the caller denies it.
function threadCreateBinding(record: Record<string, unknown>): ThreadFileBinding | null {
  const objectId = collectString(record.linkedObjectId);
  const path = collectString(record.linkedPath);
  if (objectId && path) return null;
  if (objectId) return { kind: "object", objectId };
  if (path) return { kind: "path", path };
  return null;
}

// A binding resolved to the file's path right now, or null when it cannot be
// resolved. Fail closed on every tri-state: an unknown object (undefined) and
// a deleted one (null) both deny. Hiding the discussion about a deleted file
// is the fail-closed answer and the simple one to state.
//
// Both shapes are answered from the log, and neither is taken on trust.
//
// An OBJECT binding reads the object's current path, so the thread follows its
// file through renames inside the share and stops at one that leaves it.
// Every binding written from now on is this shape: the append route converts a
// recipient's path to the granter's own object id at the accept door, where an
// object is provably at that path (`server.ts`).
//
// A PATH binding is therefore only a row written before that conversion
// existed. It is re-proved by asking which object sits at that path now, so
// such a row still cannot outlive its file — it just cannot follow one either,
// which is why new accepts do not produce them.
function resolvedThreadPath(
  chat: ShareFileChatResolver,
  binding: ThreadFileBinding | null | undefined,
): string | null {
  if (!binding) return null;
  if (binding.kind === "path") {
    return chat.objectIdAtPath(binding.path) ? binding.path : null;
  }
  const path = chat.objectCurrentPath(binding.objectId);
  return typeof path === "string" ? path : null;
}

/**
 * How threads about a shared list's records resolve: by the record's place on
 * main, never by a path another version gave it. The list's definition takes
 * no comments, and neither does a thread bound to a bare path in the list,
 * since another record may hold that path now.
 */
export function chatInCollections<Chat extends ShareFileChatResolver>(
  selector: AnyShareSelector,
  chat: Chat,
): Chat {
  const collections = "collections" in selector ? selector.collections : undefined;
  if (!collections) return chat;
  const inList = (path: unknown) =>
    typeof path === "string" && sharedCollectionOf(collections.paths, path) !== null;
  const isDefinition = (path: string | null) =>
    path !== null && inList(path) && path.endsWith(`/${SHARED_COLLECTION_DEFINITION}`);
  return {
    ...chat,
    threadFileBinding: (threadId) => {
      const binding = chat.threadFileBinding(threadId);
      return binding?.kind === "path" && inList(binding.path) ? null : binding;
    },
    objectCurrentPath: (objectId) => {
      const latest = chat.objectCurrentPath(objectId);
      const current = collections.currentPath(objectId);
      if (!inList(latest) && !inList(current)) return latest;
      return isDefinition(current) ? null : current;
    },
    objectIdAtPath: (path) => {
      if (!inList(path)) return chat.objectIdAtPath(path);
      return isDefinition(path) ? undefined : (collections.currentObject(path) ?? undefined);
    },
  };
}

// A file op that names a path in an included list. A canvas share follows its
// records as they arrive, leave and return, so it needs more than the paths:
// it serves an op's content only while that same file is still in reach, and
// takes a file that left back by the name the recipient knew it by. A file that
// replaces a list's definition takes that definition back the same way.
// Undefined when the op names no such path, and the ordinary filter decides.
function collectionMomentDecision(
  files: ShareSelector & { collections: SharedCollections },
  record: Record<string, unknown>,
  referencedPaths: readonly string[],
): ShareOpDecision | undefined {
  const { collections } = files;
  const inList = (path: string) => sharedCollectionOf(collections.paths, path) !== null;
  if (!referencedPaths.some(inList)) return undefined;
  const { objectId, momentId } = record;
  if (
    record.versionId !== MAIN_VERSION_ID ||
    typeof objectId !== "string" ||
    !hasValidShareMomentShape(record)
  )
    return { allowed: false };
  const ordinary = { ...files, collections: undefined };
  const visible = (path: string) => pathVisibleThroughShare(ordinary, path);
  const active = (path: string) => sharedCollectionOf(collections.active, path) !== null;
  const before = collectString(record.payloadBeforePath);
  const after = record.operation === "delete" ? null : collectString(record.payloadAfterPath);
  if (after !== null && collections.replaced(objectId, after, momentId)) return takenBack(after);
  const knows =
    before !== null &&
    (inList(before) ? collections.held(objectId, before, momentId) : visible(before));
  if (
    after !== null &&
    visible(after) &&
    (!active(after) || collections.held(objectId, after, momentId))
  ) {
    const current = collections.currentPath(objectId);
    if (current !== null && visible(current)) {
      const served =
        record.operation !== "rename" || knows
          ? record
          : {
              operation: "write",
              versionId: record.versionId,
              path: after,
              payloadAfterPath: after,
              payloadAfterBlobSha256: record.payloadAfterBlobSha256,
              payloadAfterContentKind: record.payloadAfterContentKind,
            };
      return filterOpForShare(ordinary, "moment.append", JSON.stringify(served));
    }
  }
  if (!knows || record.operation === "write") return { allowed: false };
  return takenBack(before);
}

// A delete that says nothing but the name the recipient knew.
function takenBack(path: string): ShareOpDecision {
  return {
    allowed: true,
    payload: {
      operation: "delete",
      versionId: MAIN_VERSION_ID,
      metadata: { origin: "sync" },
      payloadBeforeBlobSha256: null,
      path,
      payloadBeforePath: path,
    },
    blobSha256s: [],
  };
}

// The FILE-chat branch of the fail-closed share filter, for a
// path/version selector. A thread is visible through a file share when the
// file it is about is visible through that file share — resolved from the
// owner's log to the file's current path and tested by name, never taken from
// a client's word or from the display-only `linkedPathHint`.
//
// This filter serves the admitted path. Recipient decoration replaces it with
// a per-recipient object token and a serve-time path hint when a key is present.
// The granter's real object id never crosses the boundary.
//
// Chat ops are blob-free, so every decision here carries `blobSha256s: []` —
// the share-blob route reads exactly that to decide reachability, and a chat
// decision exposing a hash would silently widen blob access.
function filterFileChatOpForPathShare(
  selector: ShareSelector,
  opKind: string,
  payload: unknown,
  chat: ChatShareThreadResolver | undefined,
): ShareOpDecision {
  // No resolver wired = no way to resolve a thread to a file = nothing served.
  if (!chat) return { allowed: false };
  chat = chatInCollections(selector, chat);
  // Comments are about the live files, so they travel through a file side that
  // names files on main and through no share of one version, with or without
  // paths: a version is a fixed copy of its files and the conversation is not
  // in it. Reading follows the same rule as writing.
  if (!takesFileComments(selector)) return { allowed: false };
  const record = asRecord(payload);
  if (!record) return { allowed: false };
  const threadId = collectString(record.threadId);
  if (!threadId) return { allowed: false };
  const bound = chat.threadFileBinding(threadId);
  const boundPath = resolvedThreadPath(chat, bound);

  let path: string | null;
  if (opKind === "chat.thread.create") {
    path = resolvedThreadPath(chat, threadCreateBinding(record));
    // undefined = this op IS the first binding (the recipient append path, not
    // yet in the log). Any authoritative existing state must resolve to the
    // same file, or this create is a re-bind trying to move a thread into (or
    // out of) the share — the forgery the earliest-wins rule exists to stop.
    if (bound !== undefined && boundPath !== path) return { allowed: false };
  } else if ((FILE_CHAT_THREAD_SCOPED_KINDS as readonly string[]).includes(opKind)) {
    path = boundPath;
  } else {
    return { allowed: false };
  }
  if (path === null) return { allowed: false };
  // Gate #2 unchanged: the path must be inside the selector and classified
  // engine-tracked right now, so the chat lane inherits the secret-path floor.
  // The NORMALIZED spelling it proved is what gets served and stored.
  const servedPath = visibleSharePath(selector, path);
  if (servedPath === null) return { allowed: false };

  if (opKind === "chat.thread.create") {
    const served = pickServed(record, ["threadId", "title", "createdAtMs", "linkedAtMs"]);
    // The resolved, normalized path — not the payload's own field. The
    // recipient re-tests this value against its pinned grant, and the granter
    // resolves it against its own store, so both must read the spelling this
    // relay proved.
    served.linkedPath = servedPath;
    return { allowed: true, payload: served, blobSha256s: [] };
  }
  if (attachmentOfDeleted(opKind, record, threadId, chat)) return { allowed: false };
  // The thread-scoped kinds first serve their allowlist. Recipient
  // decoration adds token/path metadata only for attachments inside the selector.
  // Outside-selector attachments stay opaque, without an object id or path.
  return {
    allowed: true,
    payload: servedChatPayload(record, opKind as keyof typeof SERVED_CHAT_FIELDS),
    blobSha256s: [],
  };
}

// The served fields of each chat kind that hold words someone wrote. Nested
// values (an agent's report, its work status and link, a poll's options) are
// read to their strings.
const CHAT_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "chat.channel.create": ["name", "slug", "purpose"],
  "chat.thread.create": ["title", "channelSlug"],
  "chat.message.append": [
    "body",
    "authorDisplayName",
    "authorOwnerDisplayName",
    "authorReported",
    "work",
  ],
  "chat.reaction.set": ["emoji", "authorDisplayName"],
  "chat.decision.set": ["options", "optionDetails", "chosenOption"],
  "chat.message.tombstone": ["authorDisplayName", "authorOwnerDisplayName"],
};

function withholdIn(value: unknown, covers: (path: string) => boolean): unknown {
  if (typeof value === "string") return withholdChatFileLinks(value, covers);
  if (Array.isArray(value)) return value.map((item) => withholdIn(item, covers));
  const record = asRecord(value);
  return record
    ? Object.fromEntries(
        Object.entries(record).map(([key, item]) => [key, withholdIn(item, covers)]),
      )
    : value;
}

// What a recipient reads of a chat op keeps only the file links its share's
// files cover; a share without files covers none. The relay applies it on
// every read of every stored message. Appends are stored as written: the
// owner reads them whole.
//
// A link may name a folder. A member's level at a path reads it as a file in
// its parent folder, so the folder's own rule must also let them see it.
function coversLink(files: ShareSelector | null, path: string): boolean {
  if (!shareCoversLinkPath(files, path)) return false;
  return !(files && "reach" in files && files.reach && files.reach.folderLevel(path) === null);
}

// A text as a reader whose file side is `files` reads it: a Group's name or
// a label, with only the file links those files cover.
export function withheldLinkText(text: string, files: ShareSelector | null): string {
  return withholdChatFileLinks(text, (path) => coversLink(files, path));
}

function withheldLinks(
  decision: ShareOpDecision,
  opKind: string,
  files: ShareSelector | null,
): ShareOpDecision {
  if (!decision.allowed || !Object.hasOwn(CHAT_TEXT_FIELDS, opKind)) return decision;
  const served = asRecord(decision.payload);
  if (!served) return decision;
  const covers = (path: string) => coversLink(files, path);
  const payload = { ...served };
  for (const field of CHAT_TEXT_FIELDS[opKind]!) {
    if (payload[field] !== undefined) payload[field] = withholdIn(payload[field], covers);
  }
  if (Array.isArray(payload.optionDetails)) {
    payload.optionDetails = payload.optionDetails.map((detail: unknown) =>
      typeof detail === "string" && trimLikeEngine(detail).length > MAX_POLL_OPTION_DETAIL_UNITS
        ? null
        : detail,
    );
  }
  return { ...decision, payload };
}

// Who reads a share's label. The owner wrote it; a member reads real paths;
// a link holder or link agent reads paths from the shared folder down.
export type ShareLabelReader = "owner" | "member" | "link";

// A Group's name is also its share's label. Anyone but the owner reads it
// with only the file links its share's files cover, as the name reads in
// the chat, and a link reader reads those as its files show them. A selector
// that does not parse covers none. A workspace label covers what its reader's
// own file side reaches, `readerFiles` from that reader's authorization.
// Without it, it covers no file link.
export function shareLabelFor(
  selectorJson: string,
  label: string | null,
  reader: ShareLabelReader,
  readerFiles?: ShareSelector | null,
): string | null {
  if (label === null || reader === "owner") return label;
  const selector = parseStoredAnyShareSelectorJson(selectorJson);
  if (selector && !("kind" in selector)) return label;
  const files: ShareSelector | null =
    selector?.kind === "group"
      ? { paths: selector.paths, versionId: null, access: "view" }
      : selector?.kind === "workspace" && readerFiles
        ? readerFiles
        : null;
  const covered = withheldLinkText(label, files);
  if (reader === "member" || files === null) return covered;
  const projection = createAccountlessPathProjection(files);
  return projectChatFileLinks(covered, (path) => projection.projectPath(path));
}

// Which side of a workspace share a chat op belongs to: a Group the share
// reaches, a file's Comments ("files"), or neither (null). The channel comes
// from the owner's log by the earliest binding, except for the creates that
// are the binding; the channel branch then checks those against the log.
function workspaceChatSide(
  selector: WorkspaceShareSelector,
  opKind: string,
  payload: unknown,
  chat: ChatShareThreadResolver | undefined,
): ChatChannelShareSelector | "files" | null {
  if (!chat) return null;
  const record = asRecord(payload);
  if (!record) return null;
  let channelWireId: unknown;
  if (opKind === "chat.channel.create") {
    channelWireId = record.wireId;
  } else if (opKind === "chat.thread.create") {
    if (record.channelWireId === undefined) return "files";
    channelWireId = record.channelWireId;
  } else {
    const threadId = collectString(record.threadId);
    if (!threadId) return null;
    channelWireId = chat.threadChannelWireId(threadId);
    // An authoritative create with no channel binds a file's thread, and so
    // does a file binding made earlier in the same batch.
    if (channelWireId === null) return "files";
    if (channelWireId === undefined && chat.threadFileBinding(threadId)) return "files";
  }
  return workspaceGroupReach(selector, channelWireId, chat);
}

/**
 * A rename across the edge of what a reader sees, as the half they see: a
 * delete of the old path, or a write of the new one. The ordinary filter
 * judges that half. Null when the rename stays on one side.
 */
export function boundaryMove(
  files: ShareSelector,
  record: Record<string, unknown>,
  sees: (path: string, side: "before" | "after") => boolean,
  chat?: ChatShareThreadResolver,
): { departs: boolean; decision: ShareOpDecision } | null {
  const before = record.payloadBeforePath,
    after = record.payloadAfterPath;
  if (record.operation !== "rename" || typeof before !== "string" || typeof after !== "string")
    return null;
  const departs = sees(before, "before");
  if (departs === sees(after, "after")) return null;
  const half = departs
    ? {
        operation: "delete",
        versionId: record.versionId,
        path: before,
        payloadBeforePath: before,
        payloadBeforeBlobSha256: record.payloadBeforeBlobSha256,
        ...(record.beforePath === before ? { beforePath: before } : {}),
      }
    : {
        operation: "write",
        versionId: record.versionId,
        path: after,
        payloadAfterPath: after,
        payloadAfterBlobSha256: record.payloadAfterBlobSha256,
        ...(record.payloadAfterContentKind === "binary"
          ? { payloadAfterContentKind: "binary" }
          : {}),
      };
  return {
    departs,
    decision: filterOpForShare(files, "moment.append", JSON.stringify(half), chat),
  };
}

// The single decision point for what a share recipient may read. Strict
// allowlist per selector kind. Path/version selector: moment.append (all
// referenced paths visible, version matches), version.create for the shared
// version (forkSnapshots redacted), the payload-free workspace.init bootstrap
// op, and, for a selector of files on main, the seven file-chat kinds whose
// thread resolves to a file inside it. Chat-channel selector: only the
// granted channel's chat ops (see filterChatOpForChannelShare) — file, secret,
// version, and bootstrap ops stay excluded. Everything unrecognized is
// excluded either way.
export function filterOpForShare(
  selector: AnyShareSelector,
  opKind: string,
  payloadJson: string,
  chat?: ChatShareThreadResolver,
  // For a group: serve only this half. A page is read one half at a time.
  half?: "chat" | "files",
): ShareOpDecision {
  return withoutDeletedWords(
    shareReadDecision(selector, opKind, payloadJson, chat, half),
    opKind,
    chat,
  );
}

// A decision names its poll's choices. Once the relay deletes the poll's
// message, a reader reads the decision with no choices. Only reads drop them:
// the stored op keeps them, so a retry and the owner's journal still match.
// A thread's title is the one a person typed, so it stays.
function withoutDeletedWords(
  decision: ShareOpDecision,
  opKind: string,
  chat: ChatShareThreadResolver | undefined,
): ShareOpDecision {
  if (opKind !== "chat.decision.set" || !decision.allowed || !chat) return decision;
  const served = asRecord(decision.payload);
  const threadId = collectString(served?.threadId);
  const messageId = collectString(served?.messageId);
  if (!served || !threadId || !messageId || !chat.messageDeleted(threadId, messageId))
    return decision;
  const {
    options: _options,
    optionDetails: _optionDetails,
    chosenOption: _chosenOption,
    ...rest
  } = served;
  return { ...decision, payload: rest };
}

function shareReadDecision(
  selector: AnyShareSelector,
  opKind: string,
  payloadJson: string,
  chat?: ChatShareThreadResolver,
  half?: "chat" | "files",
): ShareOpDecision {
  const parsed = parseShareOpPayloadWithReferencedPaths(payloadJson);
  if (!parsed) return { allowed: false };
  const { payload, referencedPaths } = parsed;

  if (
    !("kind" in selector) &&
    "reach" in selector &&
    selector.reach &&
    opKind === "moment.append"
  ) {
    const reach = selector.reach;
    const files = { ...selector, reach: undefined };
    const record = asRecord(payload);
    if (!record || record.versionId !== "main" || !hasValidShareMomentShape(record))
      return { allowed: false };
    const moved = boundaryMove(
      files,
      record,
      (path, side) =>
        pathVisibleThroughShare(files, path) &&
        // A later rule removal can make a folder the member never saw look visible now.
        (side === "after" ||
          (typeof record.objectId === "string" &&
            typeof record.momentId === "string" &&
            reach.pathVisibleBeforeMoment(record.objectId, record.momentId, path))),
      chat,
    );
    // A member never learns what a file held after it left their reach.
    if (moved?.departs) {
      if (!moved.decision.allowed) return moved.decision;
      (moved.decision.payload as Record<string, unknown>).payloadBeforeBlobSha256 = null;
      return { ...moved.decision, reachMove: "departure" };
    }
    if (typeof record.objectId !== "string" || !selector.reach.objectVisible(record.objectId))
      return { allowed: false };
    if (!moved) return filterOpForShare(files, opKind, payloadJson, chat);
    return moved.decision.allowed ? { ...moved.decision, reachMove: "arrival" } : moved.decision;
  }

  if (isWorkspaceSelector(selector)) {
    const files = workspaceFileReach(selector);
    if (!opKind.startsWith("chat.")) return filterOpForShare(files, opKind, payloadJson, chat);
    const side = workspaceChatSide(selector, opKind, payload, chat);
    if (side === "files") {
      const binding =
        opKind === "chat.thread.create"
          ? threadCreateBinding(asRecord(payload)!)
          : chat?.threadFileBinding(String(asRecord(payload)?.threadId));
      if (binding?.kind === "object" && selector.reach) {
        if (!selector.reach.objectVisible(binding.objectId)) return { allowed: false };
        const reach = selector.reach;
        const resolver = {
          ...chat!,
          objectCurrentPath: (id: string) =>
            reach.objectVisible(id) ? reach.objectPath(id) : null,
        };
        return withheldLinks(
          filterFileChatOpForPathShare(files, opKind, payload, resolver),
          opKind,
          files,
        );
      }
      return withheldLinks(
        filterFileChatOpForPathShare(files, opKind, payload, chat),
        opKind,
        files,
      );
    }
    if (!side) return { allowed: false };
    // A Group keeps its folder path after a rename. Its old rules may be gone.
    const folderPath = asRecord(payload)?.folderPath;
    const servesFolder =
      typeof folderPath === "string" &&
      coversLink(files, folderPath) &&
      (selector.role === "admin" || selector.reach.pathExists(folderPath));
    return withheldLinks(
      filterChatOpForChannelShare(side, opKind, payload, chat, servesFolder),
      opKind,
      files,
    );
  }
  if (isGroupSelector(selector)) {
    if (!groupChannelIsOrdinary(selector, chat)) return { allowed: false };
    // The group's channel carries its chat; its folder carries its files.
    // A chat op that is not the channel's is not served through the
    // folder either: a group's chat is one channel.
    if (opKind.startsWith("chat.")) {
      if (half === "files") return { allowed: false };
      return withheldLinks(
        filterChatOpForChannelShare(chatHalfOfGroup(selector), opKind, payload, chat, true),
        opKind,
        fileHalfOfGroup(selector),
      );
    }
    if (half === "chat") return { allowed: false };
    return filterOpForShare(fileHalfOfGroup(selector), opKind, payloadJson, chat);
  }
  if (isChatChannelSelector(selector)) {
    return withheldLinks(
      filterChatOpForChannelShare(selector, opKind, payload, chat),
      opKind,
      null,
    );
  }

  // Chat follows the file share. Every chat kind routes here, so the
  // branch's own allowlist is the only way one is served — a kind it does not
  // name is denied there, not silently carried by a later branch.
  if (opKind.startsWith("chat.")) {
    return withheldLinks(
      filterFileChatOpForPathShare(selector, opKind, payload, chat),
      opKind,
      selector,
    );
  }

  if (opKind === "workspace.init") {
    // Bootstrap op with an empty payload: creates the workspace + main
    // version on the recipient's replica. Nothing to leak, nothing to redact.
    return { allowed: true, payload: {}, blobSha256s: [] };
  }

  if (opKind === "moment.append") {
    const record = asRecord(payload);
    if (!record) return { allowed: false };
    if ("collections" in selector && selector.collections) {
      const decision = collectionMomentDecision(
        { ...selector, collections: selector.collections },
        record,
        referencedPaths,
      );
      if (decision) return decision;
    }
    if (referencedPaths.some((path) => outsideSharePaths(selector, path))) {
      return { allowed: false };
    }
    if (!hasValidShareMomentShape(record)) return { allowed: false };
    const claimedVersionId = collectString(record.versionId);
    if (claimedVersionId !== targetVersionId(selector)) return { allowed: false };
    if (referencedPaths.length === 0) return { allowed: false };
    // All referenced paths must be visible. A rename across the share boundary
    // is excluded rather than leaking the outside path. The accountless server
    // may reconstruct only its visible half as a create or delete; authenticated
    // recipients keep this raw filter behavior.
    if (!referencedPaths.every((path) => pathVisibleThroughShare(selector, path))) {
      return { allowed: false };
    }
    // Build a minimal served payload from the allowlist of fields the
    // recipient's Rust share-view replay actually needs.
    // Everything else in the stored moment — author, metadata.summary,
    // metadata.correlationId, moment/object ids, lineage identity fields,
    // and raw recorded timestamps — is dropped so nothing beyond the
    // in-selector change description crosses the share boundary. The lineage
    // content hash survives because share-view replay uses it to apply
    // mutations fast-forward-only. The author is replaced with a neutral sync
    // origin.
    const afterSha = collectString(record.payloadAfterBlobSha256);
    const beforeSha = collectString(record.payloadBeforeBlobSha256);
    const served: Record<string, unknown> = {
      operation: typeof record.operation === "string" ? record.operation : null,
      // The MOMENT's own version, read from the stored op — deliberately not
      // `targetVersionId(selector)`, which would restate the selector and
      // stamp every served moment with the granted version whatever lineage it
      // came from. The equality above proves the two are equal here, so the
      // served value is the same in the honest case; carrying the moment's
      // field is what leaves the recipient an independent check
      // (`crates/dohc-engine-sync/src/share.rs`, `enforce_granted_version`)
      // rather than a copy of this one.
      versionId: claimedVersionId,
      metadata: { origin: "sync" },
      payloadBeforeBlobSha256: beforeSha,
    };
    const inPath = collectString(record.path);
    if (inPath) served.path = inPath;
    const afterPath = collectString(record.payloadAfterPath);
    if (afterPath) served.payloadAfterPath = afterPath;
    const beforePath = collectString(record.payloadBeforePath);
    if (beforePath) served.payloadBeforePath = beforePath;
    if (afterSha) served.payloadAfterBlobSha256 = afterSha;
    if (record.payloadAfterContentKind === "binary") {
      served.payloadAfterContentKind = "binary";
    }
    // Only the after-blob is ever fetched by the recipient (before-blobs are
    // never replayed), so the lineage hash does not make its blob reachable.
    const blobSha256s =
      (record.operation === "write" || record.operation === "rename") && afterSha ? [afterSha] : [];
    return { allowed: true, payload: served, blobSha256s };
  }

  if (opKind === "version.create") {
    if (selector.versionId === null) return { allowed: false };
    const record = asRecord(payload);
    if (!record) return { allowed: false };
    if (record.versionId !== selector.versionId) return { allowed: false };
    // forkSnapshots carry one row per file of the SOURCE version at fork
    // time — including files far outside the share. Redact to the selector;
    // rows whose shape is not understood are dropped, never passed through.
    // Each kept row is rebuilt to the minimal replay shape (path, blob sha,
    // content kind) so snapshot metadata and lineage (objectId,
    // latestMomentId, updatedAtMs, metadata) never leak, and the version
    // payload itself is reduced to its id + the redacted snapshots.
    const rawSnapshots = Array.isArray(record.forkSnapshots) ? record.forkSnapshots : [];
    const keptSnapshots: Array<Record<string, unknown>> = [];
    const blobSha256s: string[] = [];
    for (const raw of rawSnapshots) {
      const snapshot = asRecord(raw);
      if (!snapshot) continue;
      const path = collectString(snapshot.path);
      if (!path || !pathVisibleThroughShare(selector, path)) continue;
      const minimal: Record<string, unknown> = { path };
      const sha = collectString(snapshot.blobSha256);
      if (sha) {
        minimal.blobSha256 = sha;
        blobSha256s.push(sha);
      }
      if (snapshot.contentKind === "binary") minimal.contentKind = "binary";
      keptSnapshots.push(minimal);
    }
    return {
      allowed: true,
      payload: { versionId: selector.versionId, forkSnapshots: keptSnapshots },
      blobSha256s,
    };
  }

  return { allowed: false };
}

// The single decision point for what a share recipient may WRITE.
// `filterOpForShare` above answers the read question — "may this recipient see
// this op?" — and the two are not the same question. A recipient may read every
// file moment in the selector; it may write none of them, because a written
// moment lands in the granter's log and the granter's engine replays it.
//
// Only chat crosses in this direction today. A chat grant at
// `read-write` appends what the channel branch admits. A file share appends
// only the seven file-chat kinds: the file-chat branch's own terminal
// deny is the allowlist, so `moment.append`, `workspace.init`, `version.create`,
// and every unknown kind are refused there. This function never falls through
// to the read filter.
// The poll rules the engine applies (`normalize_poll_options` and
// `validate_chosen_option`): up to 12 distinct non-empty choices of at most
// 200 UTF-16 units, and a resolved poll either names one of them or omits
// chosenOption for a free-form reply or decline. A member append that breaks
// them would be stored here and refused by every replica, so it is refused
// here instead.
const MAX_POLL_OPTIONS = 12;
const MAX_POLL_OPTION_UNITS = 200;
const MAX_POLL_OPTION_DETAIL_UNITS = 300;
function pollDetailsValid(details: unknown, optionCount: number): boolean {
  if (details === undefined || details === null) return true;
  if (!Array.isArray(details)) return false;
  if (details.length === 0) return true;
  if (details.length !== optionCount) return false;
  return details.every((detail) => {
    if (detail === null) return true;
    if (typeof detail !== "string" || !detail.isWellFormed()) return false;
    const trimmed = trimLikeEngine(detail);
    return trimmed.length <= MAX_POLL_OPTION_DETAIL_UNITS && !/[\r\n]/u.test(trimmed);
  });
}
// Rust's `str::trim` strips Unicode White_Space; JavaScript's `trim` also
// strips U+FEFF, which is not White_Space. The relay trims the way the
// engine does, or a legitimate resolve could be refused here.
const EDGE_WHITE_SPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;
function trimLikeEngine(value: string): string {
  return value.replace(EDGE_WHITE_SPACE, "");
}
function decisionPollFieldsValid(payload: unknown): boolean {
  const record = asRecord(payload);
  if (!record) return false;
  // The engine reads a null options field as absent, and refuses a null
  // pick: its pick deserializer takes a string or nothing.
  const options = record.options ?? undefined;
  const chosen = record.chosenOption;
  if (chosen === null) return false;
  const normalized: string[] = [];
  if (options !== undefined) {
    if (!Array.isArray(options) || options.length > MAX_POLL_OPTIONS) return false;
    for (const option of options) {
      if (typeof option !== "string") return false;
      const trimmed = trimLikeEngine(option);
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_POLL_OPTION_UNITS ||
        /[\r\n]/u.test(trimmed)
      ) {
        return false;
      }
      if (normalized.includes(trimmed)) return false;
      normalized.push(trimmed);
    }
  }
  if (!pollDetailsValid(record.optionDetails, normalized.length)) return false;
  if (chosen !== undefined) {
    // The engine compares the pick as written against the trimmed choices.
    if (typeof chosen !== "string" || record.state !== "resolved" || normalized.length === 0)
      return false;
    if (!normalized.includes(chosen)) return false;
  }
  return true;
}

export function filterOpForShareAppend(
  selector: AnyShareSelector,
  opKind: string,
  payloadJson: string,
  chat?: ChatShareThreadResolver,
): ShareOpDecision {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return { allowed: false };
  }
  if (opKind === "chat.decision.set" && !decisionPollFieldsValid(payload)) {
    return { allowed: false };
  }
  const channelId = asRecord(payload)?.channelId;
  if (
    opKind === "chat.channel.create" &&
    typeof channelId === "string" &&
    isFixedChatChannelId(channelId)
  ) {
    return { allowed: false };
  }
  if (isWorkspaceSelector(selector)) {
    // Only the owner and admins create Groups, and not through this lane.
    if (opKind === "chat.channel.create") return { allowed: false };
    const side = workspaceChatSide(selector, opKind, payload, chat);
    if (side === "files") {
      const record = asRecord(payload);
      const bound =
        opKind === "chat.thread.create" && record
          ? threadCreateBinding(record)
          : chat?.threadFileBinding(String(record?.threadId));
      const path = resolvedThreadPath(chat!, bound);
      const files = workspaceFileReach(selector);
      const level = path === null ? null : pathLevel(files, path);
      if (level !== "comment" && level !== "edit") return { allowed: false };
      return filterFileChatOpForPathShare(files, opKind, payload, chat);
    }
    return side && side.access === "read-write"
      ? filterChatOpForChannelShare(side, opKind, payload, chat)
      : { allowed: false };
  }
  if (isGroupSelector(selector)) {
    if (!groupChannelIsOrdinary(selector, chat)) return { allowed: false };
    return filterChatOpForChannelShare(chatHalfOfGroup(selector), opKind, payload, chat);
  }
  if (isChatChannelSelector(selector)) {
    return filterChatOpForChannelShare(selector, opKind, payload, chat);
  }
  return takesFileComments(selector)
    ? filterFileChatOpForPathShare(selector, opKind, payload, chat)
    : { allowed: false };
}

// One change a recipient proposes to one file.
//
// This is not a moment. A recipient never supplies a moment payload: the
// served moment drops `momentId`, `objectId` and every `before*` field
// (see the read filter above), so a recipient could not state a lineage the
// granter recognizes even if it tried. It states the NET CHANGE — "the file
// you have at `basedOnPath` with content `basedOnBlobSha256` should now be at
// `afterPath` with content `afterBlobSha256`" — and the relay mints the moment
// from the granter's own facts when the granter accepts it.
export interface ProposedChange {
  // Where the GRANTER has this file. `null` for a file the recipient created,
  // which the granter therefore has nowhere.
  basedOnPath: string | null;
  // The after-hash of the last granter moment the recipient applied for this
  // file, and the one identifier both sides genuinely share. `null` for a new
  // file.
  basedOnBlobSha256: string | null;
  operation: "write" | "delete";
  // Absent for a delete: the change removes the file, so it lands nowhere and
  // carries no content.
  afterPath: string | null;
  afterBlobSha256: string | null;
  afterContentKind: "text" | "binary" | null;
  afterByteLength: number | null;
  recordedAtMs: number;
}

export type ProposedChangeDecision = { allowed: false } | { allowed: true; change: ProposedChange };

// The single decision point for what a recipient may PROPOSE. It is a third
// question, next to "may this recipient see this op?" (`filterOpForShare`) and
// "may this recipient append this op?" (`filterOpForShareAppend`), and it has
// its own function for the same reason those two do: a route must never widen
// by inheriting a neighbour's allowlist. Nothing calls this but the proposal
// route, and the append route cannot reach it.
//
// Fails closed on every field. The proven, NORMALIZED paths travel back in the
// decision, so the caller stores the strings this relay validated rather than
// the recipient's own spelling.
export function filterProposedChangeForShare(
  selector: AnyShareSelector,
  raw: unknown,
  chat?: Pick<ChatShareThreadResolver, "channelKind">,
): ProposedChangeDecision {
  // A chat grant shares no files, so it can propose no change to one.
  if (isChatChannelSelector(selector)) return { allowed: false };
  if (isWorkspaceSelector(selector)) {
    const record = asRecord(raw);
    if (
      selector.reach &&
      typeof record?.basedOnPath === "string" &&
      typeof record.afterPath === "string" &&
      record.basedOnPath !== record.afterPath &&
      selector.reach.nearestRule(record.basedOnPath) !==
        selector.reach.nearestRule(record.afterPath)
    )
      return { allowed: false };
    return filterProposedChangeForShare(workspaceFileReach(selector), raw, chat);
  }
  if (isGroupSelector(selector)) {
    if (!groupChannelIsOrdinary(selector, chat)) return { allowed: false };
    return filterProposedChangeForShare(fileHalfOfGroup(selector), raw, chat);
  }
  if (!takesProposedChanges(selector)) return { allowed: false };
  const record = asRecord(raw);
  if (!record) return { allowed: false };

  const operation = record.operation;
  if (operation !== "write" && operation !== "delete") return { allowed: false };

  const recordedAtMs = record.recordedAtMs;
  if (typeof recordedAtMs !== "number" || !Number.isSafeInteger(recordedAtMs)) {
    return { allowed: false };
  }

  // The base side. A new file states neither half; an existing one states
  // both. A half-stated base names a file without saying what the recipient
  // read, which is exactly the case the base rewrite cannot resolve.
  const claimedBasePath = record.basedOnPath;
  const claimedBaseSha = record.basedOnBlobSha256;
  let basedOnPath: string | null = null;
  let basedOnBlobSha256: string | null = null;
  if (claimedBasePath !== null || claimedBaseSha !== null) {
    if (typeof claimedBasePath !== "string" || typeof claimedBaseSha !== "string") {
      return { allowed: false };
    }
    if (!SHA256_HEX_PATTERN.test(claimedBaseSha)) return { allowed: false };
    basedOnPath = visibleSharePath(selector, claimedBasePath);
    // A canvas's layout changes only on its owner's side.
    if (basedOnPath === null || isCanvasLayoutPath(basedOnPath)) return { allowed: false };
    if (pathLevel(selector, basedOnPath) !== "edit") return { allowed: false };
    basedOnBlobSha256 = claimedBaseSha;
  }

  if (operation === "delete") {
    // A delete removes a file the granter has. It cannot delete a file the
    // granter never had, and it lands nowhere, so it states no after side.
    if (basedOnPath === null) return { allowed: false };
    if (record.afterPath != null || record.afterBlobSha256 != null) {
      return { allowed: false };
    }
    return {
      allowed: true,
      change: {
        basedOnPath,
        basedOnBlobSha256,
        operation,
        afterPath: null,
        afterBlobSha256: null,
        afterContentKind: null,
        afterByteLength: null,
        recordedAtMs,
      },
    };
  }

  const claimedAfterPath = record.afterPath;
  const claimedAfterSha = record.afterBlobSha256;
  if (typeof claimedAfterPath !== "string" || typeof claimedAfterSha !== "string") {
    return { allowed: false };
  }
  if (!SHA256_HEX_PATTERN.test(claimedAfterSha)) return { allowed: false };
  // The destination is tested exactly as the source is: a change that lands
  // outside the selector is refused rather than admitted and clipped later.
  const afterPath = visibleSharePath(selector, claimedAfterPath);
  if (afterPath === null || isCanvasLayoutPath(afterPath) || startsLeftOutList(selector, afterPath))
    return { allowed: false };
  if (pathLevel(selector, afterPath) !== "edit") return { allowed: false };

  const afterContentKind = record.afterContentKind;
  if (afterContentKind !== "text" && afterContentKind !== "binary") {
    return { allowed: false };
  }
  const afterByteLength = record.afterByteLength;
  if (
    typeof afterByteLength !== "number" ||
    !Number.isSafeInteger(afterByteLength) ||
    afterByteLength < 0
  ) {
    return { allowed: false };
  }

  return {
    allowed: true,
    change: {
      basedOnPath,
      basedOnBlobSha256,
      operation,
      afterPath,
      afterBlobSha256: claimedAfterSha,
      afterContentKind,
      afterByteLength,
      recordedAtMs,
    },
  };
}

// The Collection files a named recipient with Edit may write directly
// (ADR 0013). Everything else, deletes and renames included, stays on
// proposals.
export const COLLECTION_SCHEMA_FILE = "collection.yaml";
export const COLLECTION_AUTOMATIONS_FILE = "automations.yaml";
// Records one new-Collection batch may create.
export const MAX_NEW_COLLECTION_RECORDS = 500;
// The content one direct write may carry, summed over its files.
export const MAX_COLLECTION_WRITE_BYTES = 4 * 1024 * 1024;

// One direct write, as the decision classifies it. Every change is a text
// write with normalized paths, and `collectionPath` is never the root.
export type CollectionWrite =
  | { kind: "dataset-rules"; collectionPath: string; creates: boolean; changes: ProposedChange[] }
  // An in-place write to `<C>/collection.yaml`.
  | { kind: "schema"; collectionPath: string; change: ProposedChange }
  // An in-place write to `<C>/automations.yaml`, or creating it.
  | { kind: "automations"; collectionPath: string; change: ProposedChange }
  | { kind: "new-record"; collectionPath: string; change: ProposedChange }
  // Creates one Markdown page, `<folder>/<name>.md`, for a person in the
  // workspace with Edit. `folder` is "" at the top level.
  | { kind: "new-page"; folder: string; change: ProposedChange }
  // Creates `<P>/<N>/collection.yaml`, then an optional `automations.yaml`,
  // then `.md` records directly inside `<P>/<N>`, in that order, so the
  // owner's engine meets the schema before the records.
  | { kind: "new-collection"; collectionPath: string; changes: ProposedChange[] };

export type CollectionWriteDecision =
  | { allowed: false; reason?: string }
  | { allowed: true; write: CollectionWrite };

function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * The file selector a recipient may change a Collection through: Edit on
 * main, from a file share or a Group share whose channel is ordinary. A
 * chat share, a version share, or a lower level has none. The direct write
 * and the relayed Button press both start here.
 */
export function collectionEditSelector(
  selector: AnyShareSelector,
  chat?: Pick<ChatShareThreadResolver, "channelKind">,
): ShareSelector | null {
  if (isChatChannelSelector(selector)) return null;
  if (isGroupSelector(selector)) {
    return groupChannelIsOrdinary(selector, chat)
      ? collectionEditSelector(fileHalfOfGroup(selector), chat)
      : null;
  }
  if (isWorkspaceSelector(selector))
    return collectionEditSelector(workspaceFileReach(selector), chat);
  if (
    ("access" in selector && selector.access !== "edit") ||
    selector.versionId !== null ||
    !namesFiles(selector)
  )
    return null;
  return selector;
}

/** Edit on the Collection folder itself or a folder above it, not only on its files. */
export function coversCollectionFolder(selector: ShareSelector, folder: string): boolean {
  return (
    folder !== "" &&
    (selector.wholeWorkspace === true ||
      selector.paths.some((root) => folder === root || folder.startsWith(`${root}/`))) &&
    pathLevel(selector, `${folder}/collection.yaml`) === "edit"
  );
}

// The single decision point for what a recipient may WRITE DIRECTLY. It is a
// fourth question beside reading, appending, and proposing, and it has its
// own function for the reason those do: the direct lane must never widen by
// inheriting the proposal allowlist. It parses each change with the proposal
// rules and then narrows: an Edit grant on files in main, text writes only,
// and one of three shapes whose Collection folder the selector covers.
//
// It decides the shape only. Whether the files exist, whether the base is
// current, and whether their content is valid are the storage's and the
// route's checks.
export function filterCollectionWriteForShare(
  selector: AnyShareSelector,
  raw: unknown,
  chat?: Pick<ChatShareThreadResolver, "channelKind">,
  member?: MemberFolders | null,
): CollectionWriteDecision {
  const files = collectionEditSelector(selector, chat);
  if (files === null) return { allowed: false };
  // A workspace share writes only while the relay finds the writer's role.
  if (isWorkspaceSelector(selector) && !member) return { allowed: false };
  return decideCollectionWrite(
    files,
    raw,
    chat,
    // An included list takes new records, though its definition stays the owner's.
    (folder) =>
      coversCollectionFolder(files, folder) ||
      ("collections" in files && files.collections?.active.includes(folder) === true),
    isWorkspaceSelector(selector) ? member! : null,
  );
}

/**
 * What the relay knows about the owner's folders, for a person in the
 * workspace. Storage answers each question from the owner's current files on
 * main, and the role from its own rows, never from the request.
 */
export interface MemberFolders {
  datasetFolderFor?(path: string): string | null;
  /** The folder holds a current file at any depth. The top level ("") always does. */
  holdsFile(folder: string): boolean;
  /** The folder holds `collection.yaml` or `dataset.json`. */
  holdsSchema(folder: string): boolean;
  /** An admin creates folders: a new page or Collection may go in a folder that holds no file yet. */
  createsFolders: boolean;
}

/**
 * The same decision for a personal agent at Edit. Its reach is its owner's
 * whole main version, so it covers every Collection folder, and a new
 * Collection may also sit at the workspace's top level. Each change is
 * checked as a share of its top-level folder or file would check it.
 */
export function filterPersonalCollectionWrite(raw: unknown): CollectionWriteDecision {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NEW_COLLECTION_RECORDS + 2)
    return { allowed: false };
  const tops = new Set<string>();
  for (const entry of raw) {
    const record = asRecord(entry);
    for (const path of [record?.basedOnPath, record?.afterPath]) {
      const prepared = typeof path === "string" ? prepareSharePath(path) : null;
      if (prepared) tops.add(prepared.path.split("/", 1)[0]!);
    }
  }
  if (tops.size === 0) return { allowed: false };
  return decideCollectionWrite(
    { paths: [...tops], versionId: null, access: "edit" },
    raw,
    undefined,
    () => true,
  );
}

function decideCollectionWrite(
  files: ShareSelector,
  raw: unknown,
  chat: Pick<ChatShareThreadResolver, "channelKind"> | undefined,
  coversFolder: (folder: string) => boolean,
  member: MemberFolders | null = null,
): CollectionWriteDecision {
  const refused: CollectionWriteDecision = { allowed: false };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NEW_COLLECTION_RECORDS + 2) {
    return refused;
  }
  const changes: ProposedChange[] = [];
  // Two paths that one disk would hold as one file are one path here.
  const paths = new Set<string>();
  let bytes = 0n;
  let canonical = true;
  for (const entry of raw) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).some(
        (key) =>
          ![
            "basedOnPath",
            "basedOnBlobSha256",
            "operation",
            "afterPath",
            "afterBlobSha256",
            "afterContentKind",
            "afterByteLength",
            "recordedAtMs",
          ].includes(key),
      )
    )
      return refused;
    const decision = filterProposedChangeForShare(files, entry, chat);
    if (!decision.allowed) return refused;
    const change = decision.change;
    if (
      change.operation !== "write" ||
      change.afterContentKind !== "text" ||
      change.afterPath === null ||
      change.afterByteLength === null
    ) {
      return refused;
    }
    // A write in place names one path on both sides. Anything else moves a
    // file, which stays on proposals.
    if (change.basedOnPath !== null && change.basedOnPath !== change.afterPath) return refused;
    const key = pathCollisionKey(change.afterPath);
    if (paths.has(key)) return refused;
    paths.add(key);
    bytes += BigInt(change.afterByteLength);
    canonical &&= change.afterPath === entry.afterPath && change.basedOnPath === entry.basedOnPath;
    changes.push(change);
  }

  if (member?.datasetFolderFor && changes.every((change) => isDatasetRulePath(change.afterPath!))) {
    if (!canonical) return refused;
    if (bytes > MAX_COLLECTION_WRITE_BYTES)
      return {
        allowed: false,
        reason: `Collection write is ${bytes} bytes. The limit is ${MAX_COLLECTION_WRITE_BYTES} bytes.`,
      };
    const descriptor = changes.find(
      (change) => baseName(change.afterPath!) === "dataset.json" && change.basedOnPath === null,
    );
    const creates = descriptor !== undefined;
    const collectionPath = descriptor
      ? parentPath(descriptor.afterPath!)
      : member.datasetFolderFor(changes[0]!.afterPath!);
    if (
      !collectionPath ||
      changes.some((change) =>
        creates
          ? change.basedOnPath !== null || !change.afterPath!.startsWith(`${collectionPath}/`)
          : (change.basedOnPath === null && !change.afterPath!.endsWith(".sql")) ||
            member.datasetFolderFor!(change.afterPath!) !== collectionPath,
      )
    )
      return refused;
    const descriptorPath = `${collectionPath}/dataset.json`;
    changes.sort(
      (a, b) => Number(b.afterPath === descriptorPath) - Number(a.afterPath === descriptorPath),
    );
    return { allowed: true, write: { kind: "dataset-rules", collectionPath, creates, changes } };
  }
  if (bytes > MAX_COLLECTION_WRITE_BYTES) return refused;

  const schemaCreates = changes.filter(
    (change) =>
      change.basedOnPath === null && baseName(change.afterPath!) === COLLECTION_SCHEMA_FILE,
  );
  if (schemaCreates.length === 0) {
    if (changes.length !== 1) return refused;
    const change = changes[0]!;
    const collectionPath = parentPath(change.afterPath!);
    if (member && pathLevel(files, change.afterPath!) !== "edit") return refused;
    const file = baseName(change.afterPath!);
    // A page goes in a folder that holds a file, so a missing or hidden
    // folder answers as a folder outside reach does. Only an admin creates
    // folders. A Collection or dataset folder takes a record instead.
    if (
      member &&
      change.basedOnPath === null &&
      file.toLowerCase().endsWith(".md") &&
      !member.holdsSchema(collectionPath)
    ) {
      if (!member.holdsFile(collectionPath) && !member.createsFolders) return refused;
      return { allowed: true, write: { kind: "new-page", folder: collectionPath, change } };
    }
    if (collectionPath === "" || !coversFolder(collectionPath)) return refused;
    if (file === COLLECTION_SCHEMA_FILE && change.basedOnPath !== null) {
      return { allowed: true, write: { kind: "schema", collectionPath, change } };
    }
    if (file === COLLECTION_AUTOMATIONS_FILE) {
      return { allowed: true, write: { kind: "automations", collectionPath, change } };
    }
    if (file.toLowerCase().endsWith(".md") && change.basedOnPath === null) {
      return { allowed: true, write: { kind: "new-record", collectionPath, change } };
    }
    return refused;
  }

  // A new Collection: creates only, all directly inside one folder whose
  // parent the selector covers.
  if (schemaCreates.length !== 1) return refused;
  const schema = schemaCreates[0]!;
  const collectionPath = parentPath(schema.afterPath!);
  if (collectionPath === "" || !coversFolder(parentPath(collectionPath))) return refused;
  // A new Collection creates its folder, which only an admin may do.
  if (member && !member.createsFolders) return refused;
  let automations: ProposedChange | null = null;
  const records: ProposedChange[] = [];
  for (const change of changes) {
    if (change === schema) continue;
    if (change.basedOnPath !== null || parentPath(change.afterPath!) !== collectionPath)
      return refused;
    const file = baseName(change.afterPath!);
    if (file === COLLECTION_AUTOMATIONS_FILE) {
      if (automations !== null) return refused;
      automations = change;
    } else if (file.toLowerCase().endsWith(".md")) {
      records.push(change);
    } else {
      return refused;
    }
  }
  if (records.length > MAX_NEW_COLLECTION_RECORDS) return refused;
  return {
    allowed: true,
    write: {
      kind: "new-collection",
      collectionPath,
      changes: [schema, ...(automations ? [automations] : []), ...records],
    },
  };
}

export function isDatasetRulePath(path: string): boolean {
  return (
    /(?:^|\/)dataset\.json$|\.(?:sql|js|ts)$/u.test(path) &&
    prepareSharePath(path)?.path === path &&
    meetsEnginePathBounds(path) &&
    path.split("/").every((part) => {
      const key = pathCollisionKey(part);
      return (
        !part.includes(":") && key !== ".dohc-access" && key !== ".env" && !key.startsWith(".env.")
      );
    })
  );
}
