import { receivedReferencePin, type ReceivedReferencePin } from "./workspaceFileReferenceScopes";
import { normalizeShareLabel } from "@dohc/security-contract/share-labels";
import {
  type ShareAccess,
  isShareAccessValue,
  isShareablePathList,
  isValidShareVersionId,
} from "@dohc/security-contract/share-selector";
import {
  ShareUnavailableError,
  type ShareReachSignatures,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import { isChatShareAccessValue } from "@dohc/security-contract/share-grant";
import { parseListedReach, type ListedReach } from "@dohc/security-contract/listed-reach";
import { relayRequest } from "./relayRequest";
import { RELAY_FETCH_TIMEOUT_MS } from "./sharedChannels";
import { isSharedCollectionFolders } from "./shareViewRecords";
import { isRecord } from "@dohc/workspace-core/records";

export interface ShareViewSelector {
  paths: string[];
  versionId: string | null;
  // The level the relay states for this share. Required: it is pinned
  // with the rest of the selector and travels to the engine on every pull.
  access: ShareAccess;
  // A membership: every tracked path on main and the workspace's Groups,
  // with no paths and no version. The relay states it as
  // `{kind: "workspace"}`.
  wholeWorkspace?: true;
  // The Document Collections a canvas share includes, one that ended too, so
  // the pin never changes while the relay decides which are still shared.
  // `paths` keeps naming the canvas alone.
  collectionFolders?: string[];
}

export type WorkspaceRole = "admin" | "member";

// A restriction's display snapshot. Capture and pull must not use these paths.
export interface ShareUnconfirmedChanges {
  paths: string[];
  unchecked: boolean;
  checked: number;
  dismissedKey?: string;
}

export interface ShareViewInfo {
  receivedIdentity?: ReceivedReferencePin;
  subjectName?: string | null;
  sharerName?: string | null;
  shareId: string;
  statedShareId?: string;
  granterUserId: string;
  granterEmail: string | null;
  genericChatWritable: boolean;
  /** Whether the caller got this share by opening its link in dohc, until the owner names them. */
  fromLink?: boolean;
  /**
   * The effective selector composed from the relay's stored scope and grant
   * access, or null when the share grants a chat channel and has no file
   * selector at all. Never a softened stand-in for an unreadable response. See
   * `ShareSelectorInvalidError`.
   */
  selector: ShareViewSelector | null;
  createdAtMs: number;
}

/**
 * The relay answered with something that is not a selector this client can
 * enforce. It is refused rather than softened: a client that guesses at a
 * selector is not pinning the relay's assertion, it is inventing one, and
 * every permissive guess is wider than the grant it stands in for.
 *
 * The contract is the relay's own (`validateShareSelector` in
 * `services/sync-relay/src/shareFilter.ts`): paths are non-empty strings, and
 * a share selects at least one path OR a version.
 */
export class ShareSelectorInvalidError extends Error {
  constructor(readonly shareId: string) {
    super(`The relay did not describe share ${shareId} in a readable way.`);
    this.name = "ShareSelectorInvalidError";
  }
}

/** The relay says this account holds no such share, without saying its access was removed. */
export class ShareNotHeldError extends Error {
  constructor() {
    super("Share access request failed (404)");
    this.name = "ShareNotHeldError";
  }
}

function shareFetch(
  relay: SyncRelayConnection,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return relayRequest({
    relay,
    path,
    init,
    errors: { 404: () => new ShareUnavailableError() },
    label: "Share request",
  });
}

// Strict, because this value becomes the pinned grant every later pull is
// enforced against. `null` means "a chat grant, no file selector";
// anything unreadable throws rather than degrading into a wider grant.
function parseSelector(value: unknown, access: unknown, shareId: string): ShareViewSelector | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ShareSelectorInvalidError(shareId);
  }
  const record = value as {
    kind?: unknown;
    paths?: unknown;
    versionId?: unknown;
    collections?: unknown;
  };
  if (record.kind === "chat") return null;
  if (record.kind === "workspace") {
    if (
      readWorkspaceRole(value) === null ||
      "paths" in record ||
      "versionId" in record ||
      !isShareAccessValue(access)
    ) {
      throw new ShareSelectorInvalidError(shareId);
    }
    return { paths: [], versionId: null, access, wholeWorkspace: true };
  }
  if (record.kind === "group") {
    // A group's folder half. The relay states one access for the whole
    // group: read-write edits the folder, read-only views it. The channel
    // half is joined from Chats and never reaches a mount.
    if (
      !Array.isArray(record.paths) ||
      record.paths.length === 0 ||
      !isShareablePathList(record.paths) ||
      (record.versionId !== null && record.versionId !== undefined) ||
      !isChatShareAccessValue(access)
    ) {
      throw new ShareSelectorInvalidError(shareId);
    }
    return {
      paths: record.paths as string[],
      versionId: null,
      access: access === "read-write" ? "edit" : "view",
    };
  }
  if (!Array.isArray(record.paths)) throw new ShareSelectorInvalidError(shareId);
  // Same shared rule as the registry read-back: a path the relay could not
  // have issued is a response this client cannot enforce.
  if (!isShareablePathList(record.paths)) {
    throw new ShareSelectorInvalidError(shareId);
  }
  // The version dimension is held to the relay's own rule, from the one
  // place that states it. A version id the relay could not have issued is a
  // response this client cannot enforce, not a share that follows main:
  // reading it as `null` would silently downgrade a version share.
  if (record.versionId !== null && record.versionId !== undefined) {
    if (!isValidShareVersionId(record.versionId)) {
      throw new ShareSelectorInvalidError(shareId);
    }
  }
  const versionId = isValidShareVersionId(record.versionId) ? record.versionId : null;
  // The relay refuses to CREATE a selector that selects nothing, so a
  // response carrying one is not a grant — it is a relay this client cannot
  // enforce anything against.
  if (record.paths.length === 0 && versionId === null) {
    throw new ShareSelectorInvalidError(shareId);
  }
  // The level is held to the relay's own rule, from the same one place as the
  // version dimension. A missing or unrecognized level is refused, never read
  // as `view`: the narrowest guess is still a guess, and the record it would
  // pin outlives the response it came from.
  if (!isShareAccessValue(access)) {
    throw new ShareSelectorInvalidError(shareId);
  }
  if (record.collections !== undefined && !isSharedCollectionFolders(record.collections)) {
    throw new ShareSelectorInvalidError(shareId);
  }
  return {
    paths: record.paths as string[],
    versionId,
    access,
    ...(record.collections === undefined ? {} : { collectionFolders: record.collections }),
  };
}

function readWorkspaceRole(selector: unknown): WorkspaceRole | null {
  if (!selector || typeof selector !== "object" || !("role" in selector)) return null;
  return selector.role === "admin" || selector.role === "member" ? selector.role : null;
}

export async function fetchShareViewInfo(input: {
  relay: SyncRelayConnection;
  shareId: string;
  signal?: AbortSignal;
}): Promise<ShareViewInfo> {
  const response = await shareFetch(
    input.relay,
    `/sync/shares/${encodeURIComponent(input.shareId)}`,
    { signal: input.signal },
  );
  const body = (await response.json()) as Record<string, unknown>;
  if (typeof body.genericChatWritable !== "boolean") {
    throw new ShareSelectorInvalidError(input.shareId);
  }
  const selector = parseSelector(body.selector, body.access, input.shareId);
  if (
    selector?.wholeWorkspace &&
    (typeof body.workspaceId !== "string" || body.workspaceId.length === 0)
  ) {
    throw new ShareSelectorInvalidError(input.shareId);
  }
  return {
    receivedIdentity: receivedReferencePin(body),
    shareId: String(body.shareId ?? input.shareId),
    ...(typeof body.shareId === "string" ? { statedShareId: body.shareId } : {}),
    granterUserId: String(body.granterUserId ?? ""),
    subjectName: normalizeShareLabel(body.subjectName),
    sharerName: normalizeShareLabel(body.sharerName, 320),
    granterEmail: typeof body.granterEmail === "string" ? body.granterEmail : null,
    genericChatWritable: body.genericChatWritable,
    // A relay older than this field says nothing, and the copy's provenance stays unknown.
    ...(typeof body.fromLink === "boolean" ? { fromLink: body.fromLink } : {}),
    selector,
    createdAtMs: Number(body.createdAtMs ?? 0),
  };
}

export async function fetchShareViewAccess(input: {
  relay: SyncRelayConnection;
  shareId: string;
  signal?: AbortSignal;
}): Promise<{
  access: ShareAccess;
  fromLink?: boolean;
}> {
  const response = await relayRequest({
    relay: input.relay,
    path: `/sync/shares/${encodeURIComponent(input.shareId)}/access`,
    init: { signal: input.signal },
    errors: {
      // Only a removed grant ends the share. Any other 404 is a failed request.
      404: async (refused) => {
        const body: unknown = await refused.json();
        const code = isRecord(body) ? body.code : undefined;
        if (code === "share_access_removed") return new ShareUnavailableError();
        if (code === "not_found") return new ShareNotHeldError();
        return new Error("Share access request failed (404)");
      },
    },
    label: "Share access request",
  });
  const body: unknown = await response.json();
  if (
    !body ||
    typeof body !== "object" ||
    !("status" in body) ||
    body.status !== "current" ||
    !("access" in body) ||
    !isShareAccessValue(body.access)
  ) {
    throw new ShareSelectorInvalidError(input.shareId);
  }
  return {
    access: body.access,
    // An older relay says nothing, and the copy keeps what it knew.
    ...("fromLink" in body && typeof body.fromLink === "boolean"
      ? { fromLink: body.fromLink }
      : {}),
  };
}

/**
 * Whether a share still stands after the relay refused one of its reads. Every
 * refused read is the same 404, and below Edit so is a file the owner saved
 * again, so only the grant's own route tells the two apart. Throws when it
 * can't say, such as in an outage: that never ends a share.
 */
export async function shareStillStands(input: {
  relay: SyncRelayConnection;
  shareId: string;
}): Promise<boolean> {
  try {
    // The copy's other work waits behind this answer.
    await fetchShareViewAccess({ ...input, signal: AbortSignal.timeout(RELAY_FETCH_TIMEOUT_MS) });
    return true;
  } catch (error) {
    if (error instanceof ShareUnavailableError || error instanceof ShareNotHeldError) return false;
    throw error;
  }
}

/**
 * A membership's reach as the relay lists it now. Each share log page lists
 * it, so this reads the smallest page.
 */
export async function fetchShareViewReach(input: {
  relay: SyncRelayConnection;
  shareId: string;
  signal?: AbortSignal;
}): Promise<ListedReach> {
  const response = await shareFetch(
    input.relay,
    `/sync/shares/${encodeURIComponent(input.shareId)}/log?since=0&limit=1&includeReferences=false`,
    { signal: input.signal },
  );
  const body: unknown = await response.json();
  const reach =
    body && typeof body === "object" && "reach" in body ? parseListedReach(body.reach) : null;
  if (reach === null) throw new Error("The server did not return a readable reach for this share.");
  return reach;
}

export interface ShareViewLogProbe {
  unchanged: boolean;
  levelChanged?: true;
  hasOps?: true;
  // How far the relay read. Everything before it is outside this share.
  nextCursor?: number;
}

export async function probeShareViewLog(input: {
  relay: SyncRelayConnection;
  shareId: string;
  since: number;
  // How long the relay may wait for news before answering an empty page.
  hold?: number;
  // The level this computer knows. The relay answers at once with levelChanged
  // when its own record differs.
  level?: ShareAccess;
  // The reach signatures this computer holds for a membership.
  reach?: ShareReachSignatures;
  signal?: AbortSignal;
}): Promise<ShareViewLogProbe> {
  // Standalone share.view.pull reads the whole share log without channelWireId,
  // including group shares. Only shared-channel pulls pass a channel filter.
  const response = await shareFetch(
    input.relay,
    `/sync/shares/${encodeURIComponent(input.shareId)}/log?since=${input.since}&scan=page&includeReferences=false${input.hold ? `&hold=${input.hold}` : ""}${input.level ? `&level=${input.level}` : ""}`,
    { signal: input.signal },
  );
  const body: unknown = await response.json();
  if (
    !body ||
    typeof body !== "object" ||
    !("ops" in body) ||
    !Array.isArray(body.ops) ||
    !("hasMore" in body) ||
    typeof body.hasMore !== "boolean" ||
    !("nextCursor" in body) ||
    typeof body.nextCursor !== "number" ||
    !Number.isSafeInteger(body.nextCursor) ||
    body.nextCursor < input.since
  ) {
    throw new Error("The server did not return a readable share log.");
  }
  // This cursor is only a probe. The engine commits the next cursor after
  // applying changes and recording refusals through the full refresh path.
  // A page under other reach signatures is news even with no ops: the levels,
  // or what they reach, moved, and only the full refresh reads them again.
  const listed =
    "reach" in body && body.reach !== null && typeof body.reach === "object" ? body.reach : {};
  const reachMoved =
    input.reach !== undefined &&
    (("signature" in listed ? listed.signature : undefined) !== input.reach.signature ||
      ("visibilitySignature" in listed ? listed.visibilitySignature : undefined) !==
        input.reach.visibilitySignature);
  const hasOps = body.ops.length > 0 || body.hasMore;
  const unchanged = !hasOps && !reachMoved;
  return {
    unchanged,
    nextCursor: body.nextCursor,
    ...(hasOps ? { hasOps: true as const } : {}),
    ...("levelChanged" in body && body.levelChanged === true
      ? { levelChanged: true as const }
      : {}),
  };
}

export async function fetchShareAutomationSwitchable(input: {
  relay: SyncRelayConnection;
  shareId: string;
  collectionPath: string;
}): Promise<boolean> {
  const response = await shareFetch(
    input.relay,
    `/sync/shares/${encodeURIComponent(input.shareId)}/collection-writes?${new URLSearchParams({ collectionPath: input.collectionPath })}`,
  );
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("canSwitch" in body) ||
    typeof body.canSwitch !== "boolean"
  ) {
    throw new Error("The server did not confirm automation switches.");
  }
  return body.canSwitch;
}
