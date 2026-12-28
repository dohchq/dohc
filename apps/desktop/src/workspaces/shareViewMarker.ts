import { isRecord } from "@dohc/workspace-core/records";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { recordedShareSelector } from "./shareViewRecords";

// Reading a registry entry's share-view marker, as one rule in one place.
//
// Two surfaces ask about this marker and they must agree, because they fail
// in opposite directions when they do not:
//
//   main's `sharedViewOf` decides whether a workspace may be WRITTEN. If it
//   reads a damaged marker as "no share view", someone else's files become
//   writable — the enforcement layer failing open.
//
//   the renderer projection decides how the workspace is PRESENTED. If it
//   drops a damaged marker, the same workspace presents as an ordinary one.
//
// So presence and readability are separate questions, and only presence
// decides the restriction:
//
//   Absent -> an ordinary workspace.
//   Present -> a share view, restricted, whether or not it can be read.
//
// A stored `null` is present. It is a share-view field that lost its value,
// not a workspace that never had one. Do not read it with `?? null`, which
// reads the two as the same thing.

/**
 * Whether the entry claims to be a share view at all.
 *
 * Only an absent field means "ordinary workspace". Every other stored value,
 * `null` included, is a share view whose restrictions apply.
 */
export function shareViewIsPresent(shareView: unknown): boolean {
  return shareView !== undefined;
}

// The wire schema's bounds for an opaque id (`OPAQUE_ID` in ipc/contracts/fields.ts).
function readableId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 200;
}

export const SHARE_VIEW_REOPEN_MESSAGE =
  "This share must be reopened. In Manage workspaces, choose Remove from list on its row, then open the share code again. Its folder stays.";

/**
 * Whether a share view still names its share and the account that opened it.
 *
 * A marker missing either is damaged, whatever its grant says: it cannot
 * address its share or show whose copy this is. The renderer projection
 * presents it as damaged, and main offers and admits no write through it at
 * any level. Its files stay readable until it is reopened.
 */
export function shareViewIdentityIsIntact<
  Marker extends { readonly shareId?: unknown; readonly recipientUserId?: unknown },
>(marker: Marker): marker is Marker & { shareId: string; recipientUserId: string } {
  return readableId(marker.shareId) && readableId(marker.recipientUserId);
}

/**
 * The level a share view's PINNED grant names, or null when the grant cannot
 * be read completely.
 *
 * The grant is read back through `recordedShareSelector`, the same function
 * the refresh path uses, so the projection's verdict and the pull's verdict
 * cannot disagree. Restating the rule here would let the shell keep
 * presenting (and retrying) a share whose selector the pull permanently
 * refuses.
 */
export function readableShareLevel(grantedSelector: unknown): ShareAccess | null {
  const selector = recordedShareSelector(grantedSelector);
  return selector ? selector.access : null;
}

/**
 * The granter's email, only when it is one the wire schema will carry.
 *
 * Bounded to the schema's own limits on purpose: a damaged marker that
 * carried a 1-character email would fail the summary parse and throw out of
 * the whole projection — the zero-workspaces defect, reached through the very
 * field added to describe the damage.
 */
export function shareViewGranterEmail(shareView: unknown): string | null {
  if (!isRecord(shareView)) return null;
  const email = shareView.granterEmail;
  if (typeof email !== "string") return null;
  return email.length >= 3 && email.length <= 320 ? email : null;
}

/**
 * Who builds Personal apps: a member of a joined workspace, or the person a share named, until it
 * ends. A copy opened from a share link builds none, and neither does a saved version, since
 * Personal apps run on Main. Whether a list is included is the server's answer.
 */
export function personalAppsAllowed(shareView: unknown) {
  if (!isRecord(shareView)) return false;
  const selector = recordedShareSelector(shareView.grantedSelector);
  return (
    (shareView.ended === undefined || shareView.ended === false) &&
    selector !== null &&
    // A joined workspace is a membership. Any other share builds them once the server says a
    // person was named on it, not handed its link.
    (selector.wholeWorkspace === true || shareView.fromLink === false) &&
    selector.versionId === null &&
    shareViewIdentityIsIntact(shareView)
  );
}
