import { createHash } from "node:crypto";
import { parseLiveAuthorSnapshot } from "@dohc/live-session-contract";
import { losslessDatasetNumber } from "@dohc/security-contract/dataset-conversion";
import {
  canvasFolder,
  isWorkCard,
  Layout,
  LayoutConflict,
  marker,
  moveWidgets,
  workReferences,
  type MoveWidgets,
} from "@dohc/workspace-contracts/canvas";
import { stableJsonStringify } from "../canonicalJson";
import { currentCollectionEditGrant } from "../collectionEditGrant";
import { notFound, relayError } from "../errors";
import { CANVAS_MOVE_ORIGIN_PREFIX } from "../relayLogInputs";
import { authorizeShareGrantAction, type AuthorizedShareAction } from "../shareAuthorization";
import { collectionEditSelector, isWorkspaceSelector, pathLevel } from "../shareFilter";
import { MAX_TEXT_BYTES } from "../wireLimits";
import { assertContentQuota } from "./accountPlans";
import { canvasShareOf } from "./canvasShares";
import { currentFile, insertNewBlobs, momentFor, newBlobBytes } from "./collectionWrites";
import type { StorageContext } from "./context";
import { appendLogBatchInTransaction, maxOriginSeq } from "./log";
import { prepareReferenceAccess } from "./workReferences";
import { workspaceRoleOf } from "./workspaceMembers";

export interface CommitCanvasMovesInput {
  shareId: string;
  grantId: string;
  grantGeneration: number;
  userId: string;
  /** Their account name, or "Unnamed". Only the share's other readers get it from here. */
  humanName: string;
  moves: MoveWidgets;
  /** Whether an app the owner shared on this canvas opens for this person now. */
  opensApp: (at: CanvasAppReader, reference: string) => boolean;
  nowMs: number;
  newId: () => string;
}

export interface CanvasAppReader {
  workspaceId: string;
  grantId: string;
  userId: string;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Moves and resizes widgets in the owner's layout for a person with Edit on
 * the canvas. The relay reads the owner's current layout and replaces the
 * named widgets' bounds, so nothing the person can't see is lost or shown.
 *
 * One transaction reads the grant, the canvas's level, the layout and what
 * each widget opens for this person, then writes one ordinary change in the
 * owner's log. A widget that is hidden, not open to them, gone or somewhere
 * else now gets one and the same refusal. A repeated request changes nothing.
 */
export async function commitCanvasMoves(
  storage: StorageContext,
  input: CommitCanvasMovesInput,
): Promise<void> {
  const { grantId, userId } = input;
  const { canvasId, moves } = input.moves;
  const path = marker(canvasId);
  const wanted = new Set(moves.map((move) => move.id));
  const workspaceId = storage.readTx(() => editedWorkspace(storage, input));
  const early = storage.readTx(() => readLayout(storage, workspaceId, canvasId));
  const opens = await prepareReferenceAccess(storage, {
    workspaceId,
    userId,
    grantId,
    references: [
      ...new Set(workReferences(early.layout.cards.filter((card) => wanted.has(card.id)))),
    ],
  });

  storage.tx(() => {
    if (editedWorkspace(storage, input) !== workspaceId) throw notFound();
    const { layout, text, sha256: before } = readLayout(storage, workspaceId, canvasId);
    for (const card of layout.cards) {
      if (!wanted.has(card.id)) continue;
      const open =
        isWorkCard(card) &&
        (card.reference === "room"
          ? opensRoom(storage, input)
          : opens(card.reference) ||
            input.opensApp({ workspaceId, grantId, userId }, card.reference));
      if (!open) throw changed();
    }
    let next: Layout;
    try {
      next = moveWidgets(layout, moves);
    } catch (error) {
      throw error instanceof LayoutConflict ? changed() : error;
    }
    if (next === layout) return;
    const written = parse(text, exact) as Layout;
    next.cards.forEach((card, i) => {
      if (card !== layout.cards[i]) written.cards[i]!.bounds = card.bounds;
    });
    const bytes = Buffer.from(JSON.stringify(written, null, 2) + "\n");
    if (bytes.byteLength > MAX_TEXT_BYTES) throw relayError("payload_too_large");
    const after = sha256(bytes);
    const content = new Map([[after, bytes]]);
    assertContentQuota(storage, workspaceId, newBlobBytes(storage, workspaceId, content));
    insertNewBlobs(storage, workspaceId, content, input.nowMs);
    const originId = CANVAS_MOVE_ORIGIN_PREFIX + grantId;
    const payload = momentFor(
      storage,
      workspaceId,
      {
        operation: "write",
        basedOnPath: path,
        basedOnBlobSha256: before,
        afterPath: path,
        afterBlobSha256: after,
        afterContentKind: "text",
        afterByteLength: bytes.byteLength,
        recordedAtMs: input.nowMs,
      },
      0,
      { kind: "human", humanId: userId },
      // A desktop reads a sync save with no summary as a copy to review, never to combine.
      { nowMs: input.nowMs, newId: input.newId, summary: "Moved widgets" },
    );
    appendLogBatchInTransaction(storage, {
      workspaceId,
      originId,
      ops: [
        {
          originSeq: maxOriginSeq(storage, workspaceId, originId) + 1,
          opKind: "moment.append",
          payloadJson: stableJsonStringify(payload),
          recordedAtMs: input.nowMs,
          admittedAuthorSnapshot: parseLiveAuthorSnapshot([
            { kind: "human", humanId: userId, humanName: input.humanName },
          ]),
        },
      ],
    });
  });
}

const changed = () => relayError("stale", "That widget changed. Look again before moving it.");

/** Whether the Room that came with this canvas share is open to this person. */
function opensRoom(
  storage: StorageContext,
  { shareId, userId }: Pick<CommitCanvasMovesInput, "shareId" | "userId">,
): boolean {
  const link = canvasShareOf(storage, shareId);
  return (
    link?.part === "canvas" &&
    storage.listActiveShareGrantsForRecipient(link.roomShareId, userId).some(
      ({ grantId }) =>
        authorizeShareGrantAction({
          storage,
          grantId,
          action: "read",
          principal: { kind: "user", userId },
        }).ok,
    )
  );
}

/** The workspace, once this person's own grant gives Edit on the whole canvas. */
function editedWorkspace(storage: StorageContext, input: CommitCanvasMovesInput): string {
  const authorized = currentCollectionEditGrant(storage, input);
  const { workspaceId } = authorized.share;
  const files = canvasFiles(storage, authorized, input.userId);
  const folder = canvasFolder(input.moves.canvasId);
  const level =
    files && (files.wholeWorkspace === true || files.paths.includes(folder))
      ? pathLevel(files, marker(input.moves.canvasId))
      : null;
  if (level === null) throw notFound();
  if (level !== "edit") throw relayError("share_read_only");
  return workspaceId;
}

function canvasFiles(storage: StorageContext, authorized: AuthorizedShareAction, userId: string) {
  const { effectiveSelector, share } = authorized;
  if (
    isWorkspaceSelector(effectiveSelector) &&
    workspaceRoleOf(storage, share.workspaceId, userId) === null
  )
    return null;
  return collectionEditSelector(effectiveSelector, {
    channelKind: (wireId) => storage.findChannelCreateKind(share.workspaceId, wireId),
  });
}

// A number JavaScript can't hold exactly goes back as the text the owner saved.
type Reviver = (key: string, value: unknown, context: { source?: string }) => unknown;
const { parse, rawJSON } = JSON as unknown as {
  parse(text: string, reviver?: Reviver): unknown;
  rawJSON(text: string): unknown;
};
const exact: Reviver = (_key, value, { source }) =>
  typeof value === "number" &&
  source !== undefined &&
  (Object.is(value, -0) || losslessDatasetNumber(source) === null)
    ? rawJSON(source)
    : value;

// The owner's saved copy as it is, and its text, so every field the relay
// doesn't change goes back as they saved it.
function readLayout(
  storage: StorageContext,
  workspaceId: string,
  canvasId: string,
): { layout: Layout; text: string; sha256: string } {
  const file = currentFile(storage, workspaceId, marker(canvasId));
  const bytes = file && storage.getBlob(workspaceId, file.blobSha256);
  if (!bytes) throw notFound();
  let text: string;
  let plain: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    plain = parse(text);
  } catch {
    throw notFound();
  }
  const read = Layout.safeParse(plain);
  if (!read.success || read.data.id !== canvasId || read.data.deleted) throw notFound();
  return { layout: plain as Layout, text, sha256: file.blobSha256 };
}
