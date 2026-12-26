import { createHash } from "node:crypto";
import { isWorkCard, Layout, print } from "@dohc/workspace-contracts/canvas";
import { isCanvasLayoutPath } from "./canvasPaths";
import type { SyncRelayStorage } from "./storage";
import { MAX_BLOB_BYTES } from "./wireLimits";

// A hash alone cannot tell us which file authorized the bytes. The same
// content may occur in a layout and an independently shared ordinary file.
export type BlobSource = "owner" | "layout" | "ordinary";
export const matchesSource = (
  storage: Pick<SyncRelayStorage, "movedLayout">,
  workspaceId: string,
  versionId: string,
  sha256: string,
  path: unknown,
  source: BlobSource,
  relaySeq?: number,
  side?: "before" | "after",
) =>
  typeof path === "string" &&
  (source === "owner" ||
    (isCanvasLayoutPath(path) ||
      storage.movedLayout(workspaceId, versionId, path, sha256, relaySeq, side)) ===
      (source === "layout"));

const UNREADABLE = Buffer.from("{}\n");

// Only the owner's copy carries browser cards, future widget data, private list
// queries and settings from a newer dohc. A field reaches invited people only
// when it is named here. Keep the same representation across grants and list changes.
// An invalid layout stays unreadable, even on an older recipient.
export function sharedLayout(bytes: Uint8Array) {
  try {
    const layout = Layout.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    const { version, deleted, id, title, autoTitle, channelName, roomId } = layout;
    const cards = layout.cards
      .filter(isWorkCard)
      .map(({ id, reference, z, bounds, sticky, view }) => ({
        id,
        reference,
        z,
        bounds,
        sticky,
        view: view && { kind: view.kind, field: view.field, sort: view.sort },
      }));
    const safe = Buffer.from(
      print({ version, deleted, id, title, autoTitle, channelName, roomId, cards }),
    );
    if (safe.length <= MAX_BLOB_BYTES) return safe;
  } catch {
    // Never deliver the original bytes on a parse failure.
  }
  return UNREADABLE;
}

const layoutField =
  /\b(cards|channelName|roomId|reference|bounds|view|kind|search|filters|fieldId|value|browser|url|profile)\b(?:&#?\w{1,6};|[^\w:]){0,8}:/g;

function layoutOrBroken(json: string) {
  try {
    // Layouts always have both fields. Read their names even when spaces or
    // JSON escapes put them out of reach of the scan for damaged layouts.
    const value = JSON.parse(json);
    return "cards" in value && "roomId" in value;
  } catch {
    return true;
  }
}

/**
 * Whether a file that was a canvas layout still reads as one, valid or broken.
 * JSON that breaks off or two of a layout's own field names are enough, so a cut,
 * conflicted or re-encoded layout still counts. Never ask this about any other file.
 */
export function readsAsLayout(bytes: Uint8Array) {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString("latin1")
    .replaceAll("\0", "");
  // Only white space or a byte order mark can come before it. Whole JSON goes by its names.
  const json = text.replace(/^[\s\xef\xbb\xbf\xfe\xff]+/, "");
  if (json.startsWith("{") && layoutOrBroken(json)) return true;
  const names = new Set<string>();
  for (const [, name] of text.matchAll(layoutField)) if (names.add(name!).size > 1) return true;
  return false;
}

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const unreadableHash = hash(UNREADABLE);
type Store = Pick<
  SyncRelayStorage,
  "movedLayout" | "getBlob" | "sharedLayoutHash" | "indexSharedLayouts"
>;

// Remember the correspondence only, never a second copy of the file or a
// permission. Every download must still authorize a source revision. Startup
// indexes revision metadata once. Project the file contents on first delivery.
export function projectLayouts(storage: Store, workspaceId: string, owner = false) {
  const pending = new Map<string, { sha256: string; byteLength: number }>();
  function project(
    path: string,
    original: string,
    versionId: string,
    relaySeq?: number,
    side?: "before" | "after",
  ) {
    if (
      owner ||
      matchesSource(storage, workspaceId, versionId, original, path, "ordinary", relaySeq, side)
    )
      return original;
    const known = pending.get(original)?.sha256;
    if (known) return known;
    const cached = storage.sharedLayoutHash(workspaceId, original);
    // An older server may have saved that it couldn't read this layout. Read it again.
    if (cached && cached !== unreadableHash) return cached;
    const source = storage.getBlob(workspaceId, original);
    if (!source) return null;
    const bytes = sharedLayout(source);
    const sha256 = hash(bytes);
    if (sha256 !== cached) pending.set(original, { sha256, byteLength: bytes.byteLength });
    return sha256;
  }
  function moment(payload: Record<string, unknown>, relaySeq: number) {
    const {
      payloadBeforePath: before,
      payloadAfterPath: after,
      payloadBeforeBlobSha256: old,
      payloadAfterBlobSha256: next,
    } = payload;
    if (typeof before === "string" && typeof old === "string")
      payload.payloadBeforeBlobSha256 = project(
        before,
        old,
        String(payload.versionId),
        relaySeq,
        "before",
      );
    if (
      payload.operation === "delete" &&
      typeof before === "string" &&
      (isCanvasLayoutPath(before) ||
        (typeof old === "string" && payload.payloadBeforeBlobSha256 !== old))
    ) {
      delete payload.payloadAfterBlobSha256;
      delete payload.payloadAfterContentKind;
    } else if (typeof next === "string" && typeof after === "string") {
      const sha = project(after, next, String(payload.versionId), relaySeq);
      if (!sha) return false;
      payload.payloadAfterBlobSha256 = sha;
    }
    return true;
  }
  function snapshots(payload: Record<string, unknown>, relaySeq: number) {
    if (Array.isArray(payload.forkSnapshots))
      payload.forkSnapshots = payload.forkSnapshots.filter(
        (file: { path: string; blobSha256?: string }) => {
          if (!file.blobSha256) return true;
          const sha = project(file.path, file.blobSha256, String(payload.versionId), relaySeq);
          if (!sha) return false;
          file.blobSha256 = sha;
          return true;
        },
      );
  }
  return {
    project,
    moment,
    snapshots,
    save() {
      if (pending.size) storage.indexSharedLayouts(workspaceId, pending);
    },
  };
}

export function readSharedLayout(source: Uint8Array | null, expected: string) {
  if (!source) return null;
  const bytes = sharedLayout(source);
  return hash(bytes) === expected ? bytes : null;
}
