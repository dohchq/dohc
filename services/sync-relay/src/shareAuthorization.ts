import { isShareAccessValue, shareAccessRank } from "@dohc/security-contract/share-selector";
import {
  effectiveShareSelector,
  chatSideOf,
  fileSideOf,
  isGroupSelector,
  isLiveEditShareSelector,
  isWorkspaceSelector,
  parseStoredAnyShareSelectorJson,
  takesFileComments,
  takesProposedChanges,
  type AnyShareSelector,
  type GroupShareSelector,
  type ShareSelector,
  type PathShareSelector,
  type StoredAnyShareSelector,
  type WorkspaceShareSelector,
} from "./shareFilter";
import type {
  SyncRelayShareGrantRow,
  SyncRelayShareRow,
  SyncRelayShareWithGrantRow,
  SyncRelayStorage,
} from "./storage";
import type { WorkspaceMembers } from "./storage/workspaceMembers";
import type { WorkspaceOwnerCheck } from "./storage/workspaces";
import {
  readCurrentShareGrant,
  type CurrentShareGrantPrincipal,
} from "./storage/currentShareGrant";

/**
 * Authorizes and reads in one read transaction, so the read sees the grant
 * and access rules it was authorized under. Inside a transaction already, it
 * joins that one.
 */
export function readAuthorized<A, T>(
  storage: Pick<SyncRelayStorage, "readShareTx">,
  authorize: () => A,
  read: (authorized: A) => T,
): T {
  return storage.readShareTx(() => read(authorize()));
}

export type ShareAction =
  | "read"
  | "append"
  | "propose"
  | "direct-write"
  | "presence"
  | "live-edit"
  | "list-own-proposals"
  | "withdraw-proposal";

// A storage without the member check holds no workspace grant: it refuses them.
// One without `sharedCollections` reaches no list a canvas share includes.
type ShareAuthorizationStorage = Pick<
  SyncRelayStorage,
  | "canvasListFolders"
  | "findChannelCreateKind"
  | "getShare"
  | "getShareGrant"
  | "listActiveShareGrantsForRecipient"
> &
  WorkspaceOwnerCheck &
  Partial<Pick<SyncRelayStorage, "memberReach" | "sharedCollections">> & {
    readonly members?: Pick<WorkspaceMembers, "grantRole">;
  };

export interface AuthorizedShareAction<Selector extends AnyShareSelector = AnyShareSelector> {
  ok: true;
  share: SyncRelayShareRow;
  grant: SyncRelayShareGrantRow;
  effectiveSelector: Selector;
}

export type ShareAuthorizationResult<Selector extends AnyShareSelector = AnyShareSelector> =
  | AuthorizedShareAction<Selector>
  | { ok: false; reason: "gauntlet" | "denied" };

export type ReceivedShareAuthorityResult =
  | (AuthorizedShareAction & { genericChatWritable: boolean })
  | {
      ok: false;
      reason: "gauntlet";
      genericChatWritable: false;
      fallback: SyncRelayShareWithGrantRow | null;
    };

type ShareAuthorizationInput = {
  storage: ShareAuthorizationStorage;
  actorUserId: string;
  shareId: string;
  action: ShareAction;
};

// A storage that can't list a person's grants refuses every grant opened from
// a link (`namedOnShare`).
type ShareGrantAuthorizationInput = {
  storage: Omit<ShareAuthorizationStorage, "listActiveShareGrantsForRecipient"> &
    Partial<Pick<SyncRelayStorage, "listActiveShareGrantsForRecipient">>;
  grantId: string;
  action: ShareAction;
  principal: CurrentShareGrantPrincipal;
  generation?: number;
};

export type NamedLiveEditShareGrantResult =
  | AuthorizedShareAction<ShareSelector | WorkspaceShareSelector>
  | { ok: false; reason: "not-authorized" | "stale-selector" };

export function authorizeNamedLiveEditShareGrant(input: {
  storage: ShareGrantAuthorizationInput["storage"];
  actorUserId: string;
  grantId: string;
}): NamedLiveEditShareGrantResult {
  const current = readCurrentShareGrant(input.storage, {
    grantId: input.grantId,
    principal: { kind: "user", userId: input.actorUserId },
  });
  if (!current) return { ok: false, reason: "not-authorized" };
  const validated = validateCurrentShareGrant(input.storage, current);
  if (!validated.ok || !isLiveEditShareSelector(validated.effectiveSelector)) {
    return { ok: false, reason: "stale-selector" };
  }
  return { ...validated, effectiveSelector: validated.effectiveSelector };
}

// No app opens an old engine direct message (a `dm` channel). A share of one
// stays out of Received, even after it ends.
export function isOldDirectMessageShare(
  storage: Pick<SyncRelayStorage, "findChannelCreateKind">,
  share: { workspaceId: string; selectorJson: string },
): boolean {
  const selector = parseStoredAnyShareSelectorJson(share.selectorJson);
  return (
    selector !== null &&
    "kind" in selector &&
    selector.kind === "chat" &&
    storage.findChannelCreateKind(share.workspaceId, selector.channelWireId) === "dm"
  );
}

export function selectorTargetsBlockedChannel(
  storage: Pick<SyncRelayStorage, "findChannelCreateKind">,
  workspaceId: string,
  selector: StoredAnyShareSelector,
  use: "received" | "stream" = "stream",
): boolean {
  // A workspace share names no channel. Its Groups are checked one by one
  // (`workspaceGroupReachable`).
  if (!("kind" in selector) || selector.kind === "workspace") return false;
  const channelKind = storage.findChannelCreateKind(workspaceId, selector.channelWireId);
  // A group is a grant on an ordinary channel and its folder. Whatever the
  // channel later resolves as, anything else authorizes nothing: a direct
  // message has no folder, and a grant minted before the log named the
  // channel must not follow it into one.
  if (selector.kind === "group") return channelKind !== "channel";
  // No app opens an old engine direct message. Received leaves it out so it
  // can't pass for a Group invitation; its stream stays.
  if (use === "received" && channelKind === "dm") return true;
  return channelKind === "agent" || channelKind === null;
}

export function authorizeShareAction(
  input: ShareAuthorizationInput & { action: "propose" },
): ShareAuthorizationResult<ShareSelector>;
export function authorizeShareAction(input: ShareAuthorizationInput): ShareAuthorizationResult;
export function authorizeShareAction(input: ShareAuthorizationInput): ShareAuthorizationResult {
  const grants = input.storage.listActiveShareGrantsForRecipient(input.shareId, input.actorUserId);
  let authorized: AuthorizedShareAction | null = null;
  let denied = false;
  for (const grant of grants) {
    const result = authorizeShareGrantAction({
      storage: input.storage,
      grantId: grant.grantId,
      action: input.action,
      principal: { kind: "user", userId: input.actorUserId },
    });
    if (!result.ok) {
      denied ||= result.reason === "denied";
      continue;
    }
    if (
      authorized === null ||
      effectiveAccessRank(result.effectiveSelector) >
        effectiveAccessRank(authorized.effectiveSelector)
    ) {
      authorized = result;
    }
  }
  return authorized ?? { ok: false, reason: denied ? "denied" : "gauntlet" };
}

export function resolveReceivedShareAuthority(
  input: Omit<ShareAuthorizationInput, "action">,
): ReceivedShareAuthorityResult {
  const grants = input.storage.listActiveShareGrantsForRecipient(input.shareId, input.actorUserId);
  let readable: AuthorizedShareAction | null = null;
  let genericChatWritable = false;
  let fallback: SyncRelayShareWithGrantRow | null = null;
  for (const grant of grants) {
    const current = readCurrentShareGrant(input.storage, {
      grantId: grant.grantId,
      principal: { kind: "user", userId: input.actorUserId },
    });
    if (!current) continue;
    fallback ??= current;
    const validated = validateCurrentShareGrant(input.storage, current, "received");
    if (!validated.ok) continue;
    if (
      readable === null ||
      effectiveAccessRank(validated.effectiveSelector) >
        effectiveAccessRank(readable.effectiveSelector)
    ) {
      readable = validated;
    }
    genericChatWritable ||= actionAllowed(validated, "append");
  }
  return readable
    ? { ...readable, genericChatWritable }
    : { ok: false, reason: "gauntlet", genericChatWritable: false, fallback };
}

// A link's files: a path grant, or a Group's folder. The action is still
// judged against the whole grant, so a Group folder is never live-edited.
export function authorizeLinkShareAction(
  input: Omit<ShareGrantAuthorizationInput, "principal" | "action"> & {
    action: "read" | "live-edit" | "direct-write";
  },
): ShareAuthorizationResult<PathShareSelector> {
  const result = authorizeShareGrantAction({ ...input, principal: { kind: "link" } });
  // A link never holds a workspace share.
  const files =
    result.ok && !isWorkspaceSelector(result.effectiveSelector)
      ? fileSideOf(result.effectiveSelector)
      : null;
  if (!result.ok || !files || !("access" in files)) return { ok: false, reason: "gauntlet" };
  return { ...result, effectiveSelector: files };
}

// A link's channel: only a Group share's, while the owner's log still names
// it an ordinary channel (`selectorTargetsBlockedChannel`).
export function authorizeLinkChatAction(
  input: Omit<ShareGrantAuthorizationInput, "principal" | "action"> & { action: "read" | "append" },
): ShareAuthorizationResult<GroupShareSelector> {
  const result = authorizeShareGrantAction({ ...input, principal: { kind: "link" } });
  if (!result.ok) return result;
  return isGroupSelector(result.effectiveSelector)
    ? { ...result, effectiveSelector: result.effectiveSelector }
    : { ok: false, reason: "gauntlet" };
}

export function authorizeShareGrantAction(
  input: ShareGrantAuthorizationInput,
): ShareAuthorizationResult {
  const validated = validateShareGrant(input);
  if (!validated.ok) return validated;
  return actionAllowed(validated, input.action) ? validated : { ok: false, reason: "denied" };
}

function validateShareGrant(input: ShareGrantAuthorizationInput): ShareAuthorizationResult {
  const current = readCurrentShareGrant(input.storage, input);
  return current
    ? validateCurrentShareGrant(input.storage, current)
    : { ok: false, reason: "gauntlet" };
}

function validateCurrentShareGrant(
  storage: ShareGrantAuthorizationInput["storage"],
  current: SyncRelayShareWithGrantRow,
  use: "received" | "stream" = "stream",
): ShareAuthorizationResult {
  const { share, grant } = current;
  const storedSelector = parseStoredAnyShareSelectorJson(share.selectorJson);
  if (!storedSelector) return { ok: false, reason: "gauntlet" };
  // A workspace share is held only by people in the workspace, each through
  // an independent grant on an active member entry.
  const workspaceRole =
    "kind" in storedSelector && storedSelector.kind === "workspace"
      ? (storage.members?.grantRole(share.shareId, grant.grantId) ?? null)
      : undefined;
  if (
    workspaceRole === null ||
    (workspaceRole !== undefined &&
      (grant.principalKind !== "user" || grant.parentGrantId !== null))
  ) {
    return { ok: false, reason: "gauntlet" };
  }

  if (selectorTargetsBlockedChannel(storage, share.workspaceId, storedSelector, use)) {
    return { ok: false, reason: "gauntlet" };
  }
  // A link someone opened in dohc gives nothing while the owner names them on
  // the same share: the named grant alone decides their level and what only a
  // named person gets. Ending the name leaves the link's copy.
  if (
    grant.parentGrantId !== null &&
    grant.principalUserId !== null &&
    namedOnShare(storage, share.shareId, grant.principalUserId, use)
  ) {
    return { ok: false, reason: "gauntlet" };
  }
  if (workspaceRole !== undefined) {
    if (!isShareAccessValue(grant.access)) return { ok: false, reason: "gauntlet" };
    const reach = storage.memberReach?.(
      share.workspaceId,
      grant.principalUserId!,
      workspaceRole,
      grant.access,
    );
    if (!reach) return { ok: false, reason: "gauntlet" };
    return {
      ok: true,
      share,
      grant,
      effectiveSelector: { kind: "workspace", role: workspaceRole, reach },
    };
  }
  const effectiveSelector = effectiveShareSelector(
    // Read at most once, when this selector first judges a path in a canvas.
    () => storage.canvasListFolders(share.workspaceId),
    storedSelector,
    grant.access,
    // The lists come with the canvas for the person the owner named, never for
    // a link or a copy someone opened from one.
    grant.principalKind !== "link" && grant.parentGrantId === null
      ? storage.sharedCollections?.(share.shareId)
      : null,
  );
  if (!effectiveSelector) return { ok: false, reason: "gauntlet" };

  return { ok: true, share, grant, effectiveSelector };
}

// Whether the person holds a current grant the owner gave them by name on
// this share. A named grant has no parent, so this check never recurses. A
// storage that can't list their grants can't rule one out, so it says yes.
function namedOnShare(
  storage: ShareGrantAuthorizationInput["storage"],
  shareId: string,
  userId: string,
  use: "received" | "stream",
): boolean {
  if (!storage.listActiveShareGrantsForRecipient) return true;
  return storage.listActiveShareGrantsForRecipient(shareId, userId).some((named) => {
    if (named.parentGrantId !== null) return false;
    const current = readCurrentShareGrant(storage, {
      grantId: named.grantId,
      principal: { kind: "user", userId },
    });
    return current !== null && validateCurrentShareGrant(storage, current, use).ok;
  });
}

// A workspace member has no one level. Their pushes and proposals pass here
// when they hold the level on some folder or Group; the filter then judges
// each op's path or Group. Every other member check names its path or Group,
// because a workspace selector carries levels only per path (`pathLevel`) and
// per Group (`workspaceChatAccess`).
function actionAllowed(authorized: AuthorizedShareAction, action: ShareAction): boolean {
  const selector = authorized.effectiveSelector;
  const files = fileSideOf(selector);
  const level = files && "access" in files ? files.access : null;
  const member = isWorkspaceSelector(selector) ? selector.reach : null;
  const memberEdit = !!member && member.hasLevel("edit");
  const memberComment =
    memberEdit ||
    (!!member &&
      (member.hasLevel("comment") ||
        member.hasGroupLevel("comment") ||
        member.hasGroupLevel("edit")));
  switch (action) {
    case "read":
    case "presence":
    case "list-own-proposals":
    case "withdraw-proposal":
      return true;
    case "append": {
      if (authorized.grant.parentGrantId !== null) return false;
      const chat = chatSideOf(authorized.effectiveSelector);
      if (chat) return chat.access === "read-write";
      // A workspace share posts in its Groups and comments on its files at
      // Comment or Edit; the filter decides which Groups and files.
      return (
        files !== null &&
        takesFileComments(files) &&
        (member ? memberComment : level === "comment" || level === "edit")
      );
    }
    case "propose": {
      return (
        files !== null && takesProposedChanges(files) && (member ? memberEdit : level === "edit")
      );
    }
    // Writing a Collection's own files straight into the owner's workspace
    // (ADR 0013), for an Edit share link. A named recipient keeps the
    // proposal rule and its own route; neither widens the other.
    case "direct-write": {
      return (
        authorized.grant.principalKind === "link" &&
        files !== null &&
        files.paths.length > 0 &&
        level === "edit"
      );
    }
    case "live-edit":
      return (
        (authorized.grant.principalKind === "user" || authorized.grant.principalKind === "link") &&
        isLiveEditShareSelector(authorized.effectiveSelector) &&
        (member ? memberEdit : level === "edit")
      );
  }
}

function effectiveAccessRank(selector: AnyShareSelector): number {
  if (isWorkspaceSelector(selector)) return shareAccessRank(selector.reach.evaluated.level);
  if ("kind" in selector) {
    return selector.access === "read-write" ? 1 : 0;
  }
  return "access" in selector ? shareAccessRank(selector.access) : -1;
}
