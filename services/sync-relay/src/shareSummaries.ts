import { isShareAccessValue } from "@dohc/security-contract";
import {
  chatSideOf,
  groupChannelIsOrdinary,
  isGroupSelector,
  effectiveShareSelector,
  isLiveEditShareSelector,
  parseStoredAnyShareSelectorJson,
  type ShareLabelReader,
  storedSelectorReadable,
  type StoredAnyShareSelector,
} from "./shareFilter";
import type {
  SyncRelayStorage,
  SyncRelayGrantedShareRow,
  SyncRelayShareWithGrantRow,
  SyncRelayShareGrantRow,
  SyncRelayLinkInventoryRow,
} from "./storage";
import type { WorkspaceMembers } from "./storage/workspaceMembers";

// The selector KIND from a stored row, without trusting the rest of it. A
// row can be damaged in every other dimension and still say honestly which
// manager owns it; `undefined` means even that could not be read.
function storedSelectorKind(
  selectorJson: string,
): { selectorKind: "chat" | "group" | "workspace" } | Record<string, never> {
  try {
    const parsed: unknown = JSON.parse(selectorJson);
    const kind = (parsed as { kind?: unknown } | null)?.kind;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (kind === "chat" || kind === "group" || kind === "workspace")
    ) {
      return { selectorKind: kind };
    }
  } catch {
    // Unreadable JSON names no kind.
  }
  return {};
}

// Whether a recipient sees the granter's email. A member sees the owner by
// name only; the owner and admins see emails on the Members page.
export function showsGranterEmail(selectorJson: string): boolean {
  const kind: { selectorKind?: string } = storedSelectorKind(selectorJson);
  return kind.selectorKind !== "workspace";
}

// A workspace share's grants carry a file level; chat and Group grants carry a chat level.
export function createShareSummaries(
  storage: Pick<SyncRelayStorage, "findChannelCreateKind" | "canvasRoomShareId"> & {
    readonly members: Pick<WorkspaceMembers, "roleOf">;
  } & Partial<Pick<SyncRelayStorage, "memberReach" | "sharedCollections">>,
  labels: (
    shareId: string,
    reader: ShareLabelReader,
  ) => import("@dohc/security-contract/share-labels").ShareLabels,
  lookupUserEmail?: (userId: string) => Promise<string | null> | string | null,
  namedBrowserOrigin?: string,
) {
  const namedBrowserInvitation = (
    workspaceId: string,
    grantId: string,
    selector: StoredAnyShareSelector,
    access: string,
  ) => {
    // Judges no path, so list folders inside a canvas may stay covered.
    const effective = effectiveShareSelector("covered", selector, access);
    if (!namedBrowserOrigin || !effective) return {};
    if (
      isGroupSelector(effective) &&
      !groupChannelIsOrdinary(effective, {
        channelKind: (wireId) => storage.findChannelCreateKind(workspaceId, wireId),
      })
    )
      return {};
    const view = chatSideOf(effective)
      ? "chat"
      : isLiveEditShareSelector(effective) && !("kind" in effective)
        ? "edit"
        : null;
    return view
      ? { browserInvitationUrl: `${namedBrowserOrigin}/s/${view}/${encodeURIComponent(grantId)}` }
      : {};
  };
  const groupFileScope = (
    workspaceId: string,
    selector: StoredAnyShareSelector | null,
    access: string,
  ) => {
    const effective = selector && effectiveShareSelector("covered", selector, access);
    return effective && isGroupSelector(effective)
      ? {
          fileScope: groupChannelIsOrdinary(effective, {
            channelKind: (wireId) => storage.findChannelCreateKind(workspaceId, wireId),
          })
            ? ("served" as const)
            : ("not-served" as const),
        }
      : {};
  };
  // A canvas share states the Document Collections it includes by folder, for
  // the person the owner named. A list that ended stays stated: what a share
  // was given never changes, so a recipient's copy keeps matching it.
  const includedCollections = (
    row: Pick<SyncRelayShareWithGrantRow, "share" | "grant">,
    selector: StoredAnyShareSelector | null,
  ) =>
    selector &&
    !("kind" in selector) &&
    row.grant.principalKind !== "link" &&
    row.grant.parentGrantId === null
      ? (storage.sharedCollections?.(row.share.shareId) ?? null)
      : null;
  const shareSummaryBase = (
    row: SyncRelayShareWithGrantRow,
    reader: ShareLabelReader,
    storedSelector = parseStoredAnyShareSelectorJson(row.share.selectorJson),
  ): Record<string, unknown> => {
    const { share, grant } = row;
    // This serialization boundary is the one authority that decides whether
    // stored selector and grant access form a readable row. Every listing
    // caller gets the same damage classification.
    const selector =
      storedSelector && storedSelectorReadable(storedSelector, grant.access)
        ? storedSelector
        : null;
    const collections = includedCollections(row, selector);
    return {
      shareId: share.shareId,
      ...labels(share.shareId, reader),
      sharerName: null,
      // An unreadable row says so. It does not get a stand-in scope: empty
      // paths with no version would claim the entire live workspace, on a row
      // whose own reads answer 404. The row stays listed because it is the
      // caller's own share and ending it must remain possible — the reverse
      // path is the invariant here, and listing it reveals nothing the
      // caller did not already have.
      selector: collections ? { ...selector, collections: collections.paths } : selector,
      ...(collections && reader === "owner" && collections.active.length < collections.paths.length
        ? {
            endedCollections: collections.paths.filter(
              (path) => !collections.active.includes(path),
            ),
          }
        : {}),
      ...groupFileScope(share.workspaceId, selector, grant.access),
      access: grant.access,
      grantId: grant.grantId,
      principalKind: grant.principalKind,
      generation: grant.generation,
      // The KIND survives the damage when it can be read at all. It is what
      // routes a row to the right manager, and losing it made a damaged
      // chat grant surface in the path/version lists as an unreadable
      // path share. A kind that cannot be read is not invented.
      ...(selector ? {} : { damaged: true as const, ...storedSelectorKind(share.selectorJson) }),
      createdAtMs: share.createdAtMs,
    };
  };

  const grantedShareSummary = (
    row: SyncRelayGrantedShareRow,
    emails?: ReadonlyMap<string, string>,
    roster?: { granterEmail: string | null },
  ): Record<string, unknown> => {
    const { share, grant } = row;
    // A pending invite has no recipient user id yet; surface the addressed
    // email the granter typed. A claimed/real share resolves the email from
    // its recipient id for display.
    const recipientEmail = grant.principalUserId
      ? (emails?.get(grant.principalUserId) ?? null)
      : grant.principalEmail;
    const selector = parseStoredAnyShareSelectorJson(share.selectorJson);
    // The granter reads the label as they wrote it, so a refresh compares like with like.
    const base = shareSummaryBase(row, "owner", selector);
    return {
      ...base,
      ...ownerMembershipRole(row, base.selector),
      ...(storage.memberReach &&
      roster &&
      selector &&
      "kind" in selector &&
      selector.kind === "workspace" &&
      isShareAccessValue(grant.access)
        ? {
            memberReach: storage.memberReach(
              share.workspaceId,
              grant.principalUserId ?? `pending:${grant.grantId}`,
              (grant.principalUserId
                ? storage.members.roleOf(share.workspaceId, grant.principalUserId)?.role
                : null) === "admin"
                ? "admin"
                : "member",
              grant.access,
            ).evaluated,
          }
        : {}),
      ...(roster
        ? {
            granterUserId: share.granterUserId,
            granterEmail: roster.granterEmail,
            status: grant.status,
          }
        : {}),
      workspaceId: share.workspaceId,
      recipientUserId: grant.principalUserId,
      recipientEmail,
      revokedAtMs: grant.revokedAtMs,
      automationsGeneration: row.automationsGeneration,
      ...(selector &&
      grant.status === "active" &&
      grant.revokedAtMs === null &&
      grant.parentGrantId === null &&
      (grant.principalKind === "user" || grant.principalKind === "email")
        ? namedBrowserInvitation(share.workspaceId, grant.grantId, selector, grant.access)
        : {}),
    };
  };

  // A received membership says which role the recipient holds. The level
  // alone cannot tell an admin from a member at Edit.
  const workspaceRoleOfRow = (row: SyncRelayShareWithGrantRow, selector: unknown) => {
    if (
      !selector ||
      typeof selector !== "object" ||
      (selector as { kind?: unknown }).kind !== "workspace"
    )
      return {};
    const userId = row.grant.principalUserId;
    const role = userId ? storage.members.roleOf(row.share.workspaceId, userId)?.role : undefined;
    return role === "admin" || role === "member"
      ? { selector: { kind: "workspace", role } }
      : { selector: null, damaged: true as const, selectorKind: "workspace" };
  };

  // The owner's listing names each member's role, as the Members page does. A
  // membership whose person no longer holds a role keeps its plain selector.
  const ownerMembershipRole = (row: SyncRelayShareWithGrantRow, selector: unknown) => {
    if (
      !selector ||
      typeof selector !== "object" ||
      (selector as { kind?: unknown }).kind !== "workspace"
    )
      return {};
    const userId = row.grant.principalUserId;
    const role = userId ? storage.members.roleOf(row.share.workspaceId, userId)?.role : undefined;
    return role === "admin" || role === "member" ? { selector: { kind: "workspace", role } } : {};
  };

  const receivedShareSummary = (
    row: SyncRelayShareWithGrantRow,
    granterEmail: string | null,
    genericChatWritable: boolean,
    sharerName: string | null = granterEmail,
  ): Record<string, unknown> => {
    // Received summaries deliberately omit the workspace id: the recipient's
    // access is share-scoped, and the granter's workspace identity is not
    // theirs to see. Only the detail route adds a recipient source handle.
    const base = shareSummaryBase(row, "member");
    // A canvas share names its Room's share, which the same recipient holds.
    const roomShareId = storage.canvasRoomShareId(row.share.shareId);
    return {
      ...base,
      ...workspaceRoleOfRow(row, base.selector),
      ...(roomShareId ? { roomShareId } : {}),
      granterUserId: row.share.granterUserId,
      granterEmail,
      sharerName,
      genericChatWritable,
      // Opened from a share link in dohc, until the owner names its holder.
      fromLink: row.grant.parentGrantId !== null,
    };
  };

  const linkGrantBody = (grant: {
    grantId: string;
    shareId: string;
    principalKind: string;
    access: string;
    generation: number;
    status: string;
    createdAtMs: number;
    revokedAtMs: number | null;
    parentGrantId: string | null;
  }) => ({
    shareId: grant.shareId,
    grantId: grant.grantId,
    principalKind: grant.principalKind,
    access: grant.access,
    generation: grant.generation,
    status: grant.status,
    createdAtMs: grant.createdAtMs,
    revokedAtMs: grant.revokedAtMs,
    parentGrantId: grant.parentGrantId,
  });

  const namedGrantTransitionBody = (grant: {
    grantId: string;
    access: string;
    generation: number;
    status: string;
    revokedAtMs: number | null;
    parentGrantId: string | null;
  }) => ({
    grantId: grant.grantId,
    access: grant.access,
    generation: grant.generation,
    status: grant.status,
    revokedAtMs: grant.revokedAtMs,
    parentGrantId: grant.parentGrantId,
  });

  type DependentGrant = {
    grantId: string;
    principalUserId: string | null;
    access: string;
    generation: number;
    createdAtMs: number;
  };
  const dependentGrantSummary = async (grant: DependentGrant) => {
    let recipientEmail: string | null = null;
    if (lookupUserEmail && grant.principalUserId) {
      try {
        recipientEmail = await lookupUserEmail(grant.principalUserId);
      } catch {
        recipientEmail = null;
      }
    }
    return dependentSummary(grant, recipientEmail);
  };
  const dependentSummary = (grant: DependentGrant, recipientEmail: string | null) => ({
    grantId: grant.grantId,
    recipientUserId: grant.principalUserId,
    recipientEmail,
    access: grant.access,
    generation: grant.generation,
    createdAtMs: grant.createdAtMs,
  });

  const independentGrantSummary = (
    grant: SyncRelayShareGrantRow,
    emails: ReadonlyMap<string, string>,
  ) => {
    const recipientEmail = grant.principalUserId
      ? (emails.get(grant.principalUserId) ?? null)
      : grant.principalEmail;
    return {
      shareId: grant.shareId,
      grantId: grant.grantId,
      recipientUserId: grant.principalUserId,
      recipientEmail,
      access: grant.access,
    };
  };

  const linkInventorySummary = (
    row: SyncRelayLinkInventoryRow,
    emails: ReadonlyMap<string, string>,
  ) => {
    const { share, grant } = row;
    const storedSelector = parseStoredAnyShareSelectorJson(share.selectorJson);
    const selector =
      storedSelector && storedSelectorReadable(storedSelector, grant.access)
        ? storedSelector
        : null;
    return {
      shareId: share.shareId,
      grantId: grant.grantId,
      ...labels(share.shareId, "owner"),
      sharerName: null,
      selector,
      ...groupFileScope(share.workspaceId, selector, grant.access),
      ...(selector ? {} : { damaged: true as const, ...storedSelectorKind(share.selectorJson) }),
      access: grant.access,
      generation: grant.generation,
      status: grant.status,
      createdAtMs: grant.createdAtMs,
      revokedAtMs: grant.revokedAtMs,
      lastUsedAtMs: row.lastUsedAtMs,
      urlIssuedAtMs: row.urlIssuedAtMs,
      ...(share.creationProvenance ? { creationProvenance: share.creationProvenance } : {}),
      automationsGeneration: row.automationsGeneration,
      dependents: row.dependents.map((grant) =>
        dependentSummary(
          grant,
          grant.principalUserId ? (emails.get(grant.principalUserId) ?? null) : null,
        ),
      ),
    };
  };

  return {
    namedBrowserInvitation,
    grantedShareSummary,
    receivedShareSummary,
    linkGrantBody,
    namedGrantTransitionBody,
    dependentGrantSummary,
    independentGrantSummary,
    linkInventorySummary,
  };
}
