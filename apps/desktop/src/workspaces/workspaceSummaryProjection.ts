import { isRecord } from "@dohc/workspace-core/records";
import { normalizeShareLabel } from "@dohc/security-contract/share-labels";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { ShareSkippedOpsSummary, WorkspaceSummary } from "../ipc/bridgeContract";
import type { RegistryEntry } from "./registryStore";
import { usableShareMountRecord } from "./shareMounts";
import { canOfferApps } from "./shareProposals";
import {
  readableShareLevel,
  shareViewGranterEmail,
  shareViewIdentityIsIntact,
  shareViewIsPresent,
} from "./shareViewMarker";
import { recordedShareSelector } from "./shareViewRecords";
import { shareViewLevels, storedShareViewReach } from "./shareViewReach";

// The registry -> renderer projection. The registry file is data, not a
// contract: a record can be hand-edited, half-written by a crash, or written
// by an older build. Every entry is parsed against the wire schema before it
// reaches the renderer, and every raw record is `unknown` until then, so one
// bad row cannot take the whole workspace list with it.
//
// Damage is contained differently for the two share kinds:
//
//   A share view marker restricts. It tells the shell this workspace is
//   someone else's: read-only editors, no share surfaces, a banner. Dropping
//   it would present the workspace as an ordinary writable one. So a share
//   view whose grant cannot be read keeps its marker, loses only its level,
//   and carries `damaged` so the shell can say what happened.
//
//   A share mount row restricts nothing: read-only enforcement for
//   `shared-with-me/` is path-based. The row is what the Remove action
//   addresses, so an unreadable row is kept and marked. Dropping it would
//   strand a folder the user could not remove. Only a row with no readable
//   `shareId` or `label` is dropped: there is nothing to remove or render.
//
// Damage to the workspace itself still throws, and the refusal screen shows
// it (see `nativeWorkspaceSummaries`). Hiding a workspace would be a silent,
// unrecoverable answer to a fault the user needs to be told about.

// Every field carried into a damaged shape has to satisfy the schema that
// shape is parsed against. Twice now, a value the schema refused turned the
// fallback into the failure it was written to prevent — so damaged shapes are
// built from bounded reads, never from raw ones.
function boundedString(value: unknown, min: number, max: number): string | null {
  return typeof value === "string" && value.length >= min && value.length <= max ? value : null;
}

/**
 * Project one registry entry for the renderer.
 *
 * A share view keeps its marker even when its grant is unreadable, and a
 * mount row keeps its identity so it stays removable. Anything still
 * unreadable after that is the workspace itself, and throws.
 */
export function workspaceSummaryFor(entry: RegistryEntry): WorkspaceSummary {
  const shareMountsShape = WorkspaceSummary.shape.shareMounts;

  const rawShareView: unknown = entry.shareView;
  let shareView: Record<string, unknown> | undefined;
  if (shareViewIsPresent(rawShareView)) {
    // Present, so restricted — readable or not. A non-object value here is
    // still a share view that lost its marker, never an ordinary workspace.
    const raw = isRecord(rawShareView) ? rawShareView : {};
    // Identity and the pinned grant must be readable before this copy can sync.
    const shareId = boundedString(raw.shareId, 1, 200);
    const recipientUserId = boundedString(raw.recipientUserId, 1, 200);
    const relayUrl = boundedString(raw.relayUrl, 1, 500);
    const pinned = readableShareLevel(raw.grantedSelector);
    // A membership that waits to send takes View where its pin says Edit, as
    // every write gate does (shareViewReach.ts).
    const level =
      pinned === "edit" &&
      raw.editingNotReady === true &&
      recordedShareSelector(raw.grantedSelector)?.wholeWorkspace === true
        ? "view"
        : pinned;
    const genericChatWritable = raw.genericChatWritable === true;
    const damaged = level === null || !shareViewIdentityIsIntact(raw);
    const rebuilding =
      isRecord(raw.rebuild) && boundedString(raw.rebuild.rebuildId, 1, 200) !== null;
    const canSendChanges =
      !damaged && raw.ended !== true && !rebuilding && shareViewLevels(raw).highest === "edit";
    // Ancillary metadata normalizes FAIL-SOFT and independently: each field
    // is kept when the wire schema will carry it and dropped when it will
    // not. Dropping one costs a line of display; rejecting the record costs
    // the whole workspace list.
    const skipped = ShareSkippedOpsSummary.safeParse(raw.skippedOps);
    const unconfirmed = WorkspaceSummary.shape.shareView
      .unwrap()
      .shape.unconfirmedChanges.safeParse(raw.unconfirmedChanges);
    shareView = {
      ...(shareId !== null ? { shareId } : {}),
      ...(recipientUserId !== null ? { recipientUserId } : {}),
      ...(relayUrl !== null ? { relayUrl } : {}),
      granterEmail: shareViewGranterEmail(raw),
      ...(normalizeShareLabel(raw.subjectName)
        ? { subjectName: normalizeShareLabel(raw.subjectName) }
        : {}),
      ...(normalizeShareLabel(raw.sharerName, 320)
        ? { sharerName: normalizeShareLabel(raw.sharerName, 320) }
        : {}),
      ...(damaged
        ? { damaged: true as const }
        : { access: level, canSendChanges, genericChatWritable }),
      ...(canSendChanges && canOfferApps(raw) ? { canOfferApps: true as const } : {}),
      ...(!damaged && recordedShareSelector(raw.grantedSelector)?.wholeWorkspace === true
        ? {
            membership: true as const,
            ...(raw.role === "admin" || raw.role === "member" ? { role: raw.role } : {}),
            ...(boundedString(raw.membersWorkspaceId, 1, 200) !== null
              ? { membersWorkspaceId: raw.membersWorkspaceId }
              : {}),
            ...storedFileLevels(raw),
            ...storedGroupLevels(raw, pinned, level),
          }
        : {}),
      ...(!damaged && recordedShareSelector(raw.grantedSelector)?.collectionFolders
        ? { collectionFolders: recordedShareSelector(raw.grantedSelector)!.collectionFolders }
        : {}),
      // Pinned to any version id, as the relay reads the pin for comments. It
      // only takes something away, so it stands on a marker damaged otherwise.
      ...(typeof recordedShareSelector(raw.grantedSelector)?.versionId === "string"
        ? { savedVersion: true as const }
        : {}),
      ...(!damaged && level !== "edit" && raw.editingNotReady === true
        ? { editingNotReady: true as const }
        : {}),
      ...(raw.ended === true ? { ended: true } : {}),
      ...(rebuilding && isRecord(raw.rebuild)
        ? { updatingAccess: true as const, ...rebuildStop(raw.rebuild.stopped) }
        : {}),
      ...accessSaved(raw.accessSaved),
      ...(raw.unsavedPaths !== undefined
        ? {
            unsavedPaths:
              Array.isArray(raw.unsavedPaths) &&
              raw.unsavedPaths.every((path) => typeof path === "string")
                ? raw.unsavedPaths
                : null,
          }
        : {}),
      ...(skipped.success ? { skippedOps: skipped.data } : {}),
      ...(unconfirmed.success ? { unconfirmedChanges: unconfirmed.data } : {}),
    };
  }

  const rawMounts: unknown = entry.shareMounts;
  const shareMounts = Array.isArray(rawMounts)
    ? rawMounts
        .map((row: unknown) => {
          if (!isRecord(row)) return row;
          // Same split as the share view. A mount's authoritative fields are
          // its identity and its grant — and its label is part of that
          // identity: it names the folder on disk, and a label this app would
          // never materialize through cannot be trusted to address one.
          const shareId = boundedString(row.shareId, 1, 200);
          const label = boundedString(row.label, 1, 64);
          const usableRecord = usableShareMountRecord(rawMounts, row);
          const level = readableShareLevel(row.grantedSelector);
          const damaged = shareId === null || !usableRecord || level === null;
          const skipped = ShareSkippedOpsSummary.safeParse(row.skippedOps);
          return {
            ...(shareId !== null ? { shareId } : {}),
            ...(label !== null ? { label } : {}),
            granterEmail: shareViewGranterEmail(row),
            ...(damaged ? { damaged: true as const } : { access: level }),
            ...(row.ended === true ? { ended: true } : {}),
            ...(skipped.success ? { skippedOps: skipped.data } : {}),
          };
        })
        .filter((row) => shareMountsShape.safeParse([row]).success)
    : undefined;

  const sync = entry.remote ? "on" : entry.pausedRemote ? "paused" : undefined;
  const rawChannels: unknown = entry.sharedChannels;
  const joinedChatCount = Array.isArray(rawChannels)
    ? rawChannels.filter((row: unknown) => isRecord(row) && row.left !== true).length
    : 0;

  return WorkspaceSummary.parse({
    ...entry,
    ...(sync ? { sync } : {}),
    ...(joinedChatCount > 0 ? { joinedChatCount } : {}),
    shareView,
    ...(shareMounts ? { shareMounts } : {}),
  });
}

/** Project the whole registry. */
export function workspaceSummariesFrom(entries: readonly RegistryEntry[]): WorkspaceSummary[] {
  return entries.map(workspaceSummaryFor);
}

// The recovery folder a rebuild saved into, when the record names one inside
// the copy's recovery root.
// A membership's file levels from the reach stored with it, mirroring
// `grantLevels` so the renderer knows per-path editability without re-reading
// the registry. An unreadable stored reach gives no level anywhere.
function storedFileLevels(raw: Record<string, unknown>) {
  if (raw.reach === undefined) return {};
  const reach = storedShareViewReach(raw);
  if (reach === null) return { fileLevels: { rootLevel: null, folders: [] } };
  const waits = raw.editingNotReady === true;
  const cap = (value: ShareAccess | null): ShareAccess | null =>
    waits && value === "edit" ? "view" : value;
  return {
    fileLevels: {
      rootLevel: cap(reach.rootLevel),
      folders: reach.folders.map(({ path, level }) => ({
        path,
        level: cap(level) ?? "view",
      })),
    },
  };
}

// A membership's Group levels from the reach stored with it. Without a
// stored reach, Chats gives every Group the member level, which is the
// pinned one when the copy shows View while it waits to send. A stored reach
// it can't read gives every Group View, since the write gate takes no post then.
function storedGroupLevels(
  raw: Record<string, unknown>,
  pinned: ShareAccess | null,
  shown: ShareAccess | null,
) {
  if (raw.reach === undefined)
    return pinned !== null && pinned !== shown
      ? { groupLevels: { groupDefault: pinned, groups: [] } }
      : {};
  const reach = storedShareViewReach(raw);
  return {
    groupLevels:
      reach === null
        ? { groupDefault: "view" as const, groups: [] }
        : { groupDefault: reach.groupDefault, groups: [...reach.groups] },
  };
}

function accessSaved(raw: unknown): { accessSaved?: { folder: string; count: number } } {
  if (
    !isRecord(raw) ||
    typeof raw.count !== "number" ||
    !Number.isSafeInteger(raw.count) ||
    raw.count < 0
  )
    return {};
  const folder = boundedString(raw.folder, 1, 300);
  if (
    folder === null ||
    !folder.startsWith(".dohc/local/recovery/") ||
    folder.split("/").some((part) => part === ".." || part === "")
  )
    return {};
  return { accessSaved: { folder, count: raw.count } };
}

// Why a joined copy's rebuild stopped, when the record says so readably.
function rebuildStop(raw: unknown): {
  updatingAccessStopped?: {
    reason: "waiting" | "failed" | "ended";
    title?: string;
    detail: string;
    cause?: string;
  };
} {
  if (
    !isRecord(raw) ||
    (raw.reason !== "waiting" && raw.reason !== "failed" && raw.reason !== "ended")
  )
    return {};
  const detail = boundedString(raw.detail, 0, 2_000);
  const title = boundedString(raw.title, 1, 200);
  const cause = boundedString(raw.cause, 1, 200);
  return detail === null
    ? {}
    : {
        updatingAccessStopped: {
          reason: raw.reason,
          ...(title === null ? {} : { title }),
          detail,
          ...(cause === null ? {} : { cause }),
        },
      };
}
