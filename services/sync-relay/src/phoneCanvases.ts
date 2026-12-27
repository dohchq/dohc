import { randomUUID } from "node:crypto";
import { drawingRevisions } from "@dohc/excalidraw-scene/agent";
import { penLine } from "@dohc/excalidraw-scene/canvas";
import {
  type ArrangeCanvas,
  type KnownCard,
  insertedWidget,
  type DrawCanvas,
  inkPath,
  arrangeCanvas,
  LayoutConflict,
  sameCanvas,
  canvasFolder,
  createdRoomId,
  Layout,
  newCanvas,
  print,
  roomSize,
  type CreateCanvas,
} from "@dohc/workspace-contracts/canvas";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { nameSlug } from "@dohc/workspace-contracts/names";
import {
  CHATS_METHOD,
  DaemonRefusalError,
  isIdempotencyKeyReuseRefusal,
  ChatsLiveAdapter,
  type VersionedLiveAdapter,
} from "@dohc/workspace-engine-client";
import type { AutomationReplica } from "./automationReplicas";
import { RelayError } from "./errors";
import { EMPTY_SKETCH_DOCUMENT, isFileExistsError, saveSketchInCopy } from "./phoneSketches";
import { canvasReferences, type CanvasLibrary } from "./phoneWorkReferences";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { recordNoChange } from "./storage/operationRecords";

function readLayout(text: string) {
  try {
    return Layout.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function hasConflict(files: VersionedLiveAdapter, workspaceId: string, path: string) {
  let afterConflictId: string | undefined;
  do {
    const page = await files.listTextConflicts({
      workspaceId,
      status: "open",
      bodies: "withheld",
      afterConflictId,
    });
    if (page.conflicts.some((c) => c.targetVersionId === "main" && c.path === path)) return true;
    afterConflictId = page.nextAfterConflictId ?? undefined;
  } while (afterConflictId);
  return false;
}

// A locally created channel's wire ID is its channel ID. Reserve the folder with
// the complete layout so a retry never has to overwrite a later desktop edit.
export async function createPhoneCanvas(
  replica: AutomationReplica,
  files: VersionedLiveAdapter,
  storage: SyncRelayStorage,
  { requestId: id, title, autoTitle, path }: CreateCanvas & { path: string },
  authorize: () => Promise<void>,
  signal: AbortSignal,
) {
  const { workspaceId } = replica;
  const target = { workspaceId, versionId: "main", path };
  const folderPath = canvasFolder(id);
  const chats = new ChatsLiveAdapter(replica.client, replica.workspace, { workspaceId });
  const roomId = createdRoomId(id);
  const correlationId = "phone-canvas:" + id;
  const momentId = "moment-phone-canvas-" + id;
  const layout = newCanvas(title, id);
  // The engine keeps the My agent prefix for agent chats.
  if (/^my-agent(?:-|$)/u.test(nameSlug(layout.channelName)))
    layout.channelName = newCanvas("Canvas", id).channelName;
  const name = layout.channelName;
  const [width, height] = roomSize;
  const [current, receipt, channels] = await Promise.all([
    files.readTextFile({ ...target, maxBytes: LIVE_MARKDOWN_MAX_BYTES }),
    files.getMoment({ workspaceId, momentId }),
    chats.listChannels({ workspaceId }),
  ]);
  const slug = nameSlug(name);
  const occupants = channels.filter(
    (c) => c.folderPath === folderPath || c.slug === slug || c.channelId === roomId,
  );
  const channel = occupants[0];
  if (
    channel &&
    (!current ||
      occupants.length !== 1 ||
      channel.folderPath !== folderPath ||
      channel.name !== name ||
      channel.kind !== "channel" ||
      channel.type !== "chat" ||
      (await chats.getChannelWireId({ workspaceId, channelId: channel.channelId })) !== roomId)
  )
    return null;

  let objectId: string;
  if (current || receipt) {
    if (
      !current?.text ||
      !receipt?.afterText ||
      receipt.path !== path ||
      receipt.metadataCorrelationId !== correlationId ||
      receipt.objectId !== current.objectId ||
      receipt.versionId !== "main"
    )
      return null;
    const original = readLayout(receipt.afterText);
    const saved = readLayout(current.text);
    if (
      original?.title !== title ||
      original.autoTitle !== autoTitle ||
      saved?.id !== id ||
      saved.channelName !== name ||
      saved.roomId !== roomId ||
      saved.deleted
    )
      return null;
    objectId = current.objectId;
  } else {
    if (
      (await files.listTextFilePage({ ...target, under: folderPath, limit: 1 })).files.length ||
      (await files.readTextFile({ ...target, path: folderPath, maxBytes: 0 }))
    )
      return null;
    await authorize();
    const created = await files.writeTextFile({
      ...target,
      text: print({
        ...layout,
        autoTitle,
        roomId,
        cards: [
          {
            id: randomUUID(),
            reference: "room",
            z: 1,
            bounds: { x: -width / 2, y: -height / 2, width, height },
          },
        ],
      }),
      publish: true,
      createOnly: true,
      momentId,
      requestId: correlationId,
      metadata: { origin: "api", correlationId },
      author: { kind: "human", humanId: replica.ownerUserId },
    });
    objectId = created.object.id;
  }
  if (!channel) {
    await authorize();
    await chats.request(
      CHATS_METHOD.channelCreate,
      { channelId: roomId, name, kind: "channel", type: "chat", folderPath },
      { idempotencyKey: roomId },
    );
  }
  await replica.sync(signal);
  if (
    storage.objectIdAtPathInVersion(target) !== objectId ||
    storage.findChannelCreateFolderPath(workspaceId, roomId) !== folderPath ||
    (await hasConflict(files, workspaceId, path))
  )
    throw new RelayError(
      "server_busy",
      "Your server could not confirm the new canvas yet. Try again.",
      503,
    );
  return { ok: true, path, objectId } as const;
}

async function drawOnCanvas(
  replica: AutomationReplica,
  files: VersionedLiveAdapter,
  storage: SyncRelayStorage,
  input: DrawCanvas,
  authorize: () => Promise<void>,
  signal: AbortSignal,
) {
  const { workspaceId } = replica;
  const folder = canvasFolder(input.id);
  const path = inkPath(folder);
  const target = { workspaceId, versionId: "main", path };
  const requestId = "canvas-ink-" + input.requestId;
  const current = () => storage.objectIdAtPathInVersion(target);
  let objectId = input.drawingId;
  if (await hasConflict(files, workspaceId, path)) return null;
  if (!objectId) {
    const momentId = "moment-phone-" + requestId;
    const receipt = await files.getMoment({ workspaceId, momentId });
    if (receipt) {
      if (
        receipt.path !== path ||
        receipt.metadataCorrelationId !== requestId ||
        receipt.versionId !== "main" ||
        !receipt.objectId
      )
        return null;
      objectId = receipt.objectId;
    } else {
      if (current()) return null;
      await authorize();
      const created = await files.writeTextFile({
        ...target,
        requestId,
        momentId,
        createOnly: true,
        publish: true,
        text: EMPTY_SKETCH_DOCUMENT,
        author: { kind: "human", humanId: replica.ownerUserId },
        metadata: { origin: "api", correlationId: requestId },
      });
      objectId = created.object.id;
      await replica.sync(signal);
    }
  }
  if (current() !== objectId) return null;
  const result = await saveSketchInCopy(
    replica,
    workspaceId,
    {
      operation: "saveSketch",
      requestId,
      objectId,
      path,
      elements: [],
    },
    signal,
    authorize,
    async (scene) => {
      const byId = new Map(scene.map((e) => [e.id, e]));
      const add = input.strokes.flatMap(({ id, points }) => {
        const old = byId.get(id);
        const line = penLine(points);
        if (!old) return [{ ...line, id, strokeColor: "#203b39" }];
        if (
          old.isDeleted ||
          old.type !== "line" ||
          old.x !== line.x ||
          old.y !== line.y ||
          JSON.stringify(old.points) !== JSON.stringify(line.points)
        )
          throw new LayoutConflict();
        return [];
      });
      await authorize();
      if (current() !== objectId) throw new LayoutConflict();
      return drawingRevisions(scene, { add }, Date.now())
        .filter((e) => !byId.has(e.id))
        .map((e) => ({
          ...e,
          customData: { dohc: { version: 1, folder } },
        }));
    },
  );
  if (
    !result.ok ||
    result.lostElementIds.length ||
    current() !== objectId ||
    (await hasConflict(files, workspaceId, path))
  )
    return null;
  const visible = new Set(result.elements.map((e) => e.id));
  if (!input.strokes.every((s) => visible.has(s.id))) return null;
  return { ok: true, path, objectId } as const;
}

export async function editPhoneCanvas(
  replica: AutomationReplica,
  files: VersionedLiveAdapter,
  library: CanvasLibrary,
  input: (ArrangeCanvas | DrawCanvas) & { path: string },
  authorize: () => Promise<void>,
  signal: AbortSignal,
) {
  const { workspaceId } = replica;
  const { storage } = library;
  const { path, objectId, id, roomId, requestId } = input;
  const target = { workspaceId, versionId: "main", path };
  const folder = canvasFolder(id);
  const current = (hash: string) =>
    storage.objectIdAtPathInVersion(target) === objectId &&
    storage.currentFileBlobSha256(target) === hash &&
    storage.findChannelCreateFolderPath(workspaceId, roomId) === folder;
  let insertedCard: KnownCard | undefined;
  const save = async () => {
    const chats = new ChatsLiveAdapter(replica.client, replica.workspace, { workspaceId });
    const [file, channels, conflict, version] = await Promise.all([
      files.readTextFile({ ...target, maxBytes: LIVE_MARKDOWN_MAX_BYTES }),
      chats.listChannels({ workspaceId }),
      hasConflict(files, workspaceId, path),
      files.getActiveVersion({ workspaceId }),
    ]);
    if (
      version?.id !== "main" ||
      conflict ||
      !file?.text ||
      file.objectId !== objectId ||
      !current(file.sha256)
    )
      return null;
    // Other Groups can use this folder. Only the saved Room is part of the canvas.
    let matched = false;
    for (const { channelId, folderPath, kind, type } of channels) {
      if (folderPath !== folder || kind !== "channel" || type !== "chat") continue;
      if ((await chats.getChannelWireId({ workspaceId, channelId })) !== roomId) continue;
      if (matched) return null;
      matched = true;
    }
    if (!matched) return null;
    const layout = readLayout(file.text);
    if (!layout || layout.deleted || !sameCanvas(layout, input)) return null;
    if ("strokes" in input) return file.sha256;
    const removed = new Set(input.changes.filter((c) => !c.to).map((c) => c.before.id));
    const added = await canvasReferences(
      library,
      replica.ownerUserId,
      workspaceId,
      input.additions,
      input.additions && layout.cards.filter((c) => !removed.has(c.id)),
    );
    if (!added) return null;
    const next = arrangeCanvas(layout, input, added.references);
    await authorize();
    if (!current(file.sha256) || !added.current()) return null;
    const correlationId = "phone-arrange:" + requestId;
    const operation = {
      accountId: replica.ownerUserId,
      operationId: correlationId,
      binding: { workspaceId, operation: "arrangeCanvas", args: input },
    };
    if (next === layout) {
      // Retrying a skipped addition after a desktop removal must not restore the widget.
      const skipped = input.additions?.some((a) => !layout.cards.some((c) => c.id === a.id));
      if (skipped && !recordNoChange(storage as StorageContext, operation)) return null;
      return file.sha256;
    }
    if (input.additions && storage.lookupAccountOperation(operation).kind !== "absent") return null;
    const text = print(next);
    if (Buffer.byteLength(text) > LIVE_MARKDOWN_MAX_BYTES) return null;
    const saved = await files.writeTextFile({
      ...target,
      text,
      publish: true,
      expectedSha256: file.sha256,
      requestId: correlationId,
      metadata: { origin: "api", correlationId },
      author: { kind: "human", humanId: replica.ownerUserId },
    });
    insertedCard = insertedWidget(layout, next, input);
    return saved.snapshot.sha256;
  };
  try {
    const hash = await (replica.withSyncPaused ? replica.withSyncPaused(save, signal) : save());
    if (!hash) return null;
    if ("strokes" in input) {
      const check = async () => {
        await authorize();
        if (!current(hash)) throw new LayoutConflict();
      };
      await check();
      const result = await drawOnCanvas(replica, files, storage, input, check, signal);
      return current(hash) && !(await hasConflict(files, workspaceId, path)) ? result : null;
    }
    await replica.sync(signal);
    if ((await hasConflict(files, workspaceId, path)) || !current(hash)) return null;
    return { ok: true, path, objectId, ...(insertedCard && { insertedCard }) } as const;
  } catch (error) {
    if (
      error instanceof LayoutConflict ||
      ("strokes" in input && isFileExistsError(error)) ||
      isIdempotencyKeyReuseRefusal(error) ||
      (error instanceof DaemonRefusalError && error.message === "write-precondition-failed")
    )
      return null;
    throw error;
  }
}
