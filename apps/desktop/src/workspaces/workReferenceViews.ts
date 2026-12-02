import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { WorkReferenceView } from "../ipc/bridgeContract";

type WorkReferenceResolution = Awaited<ReturnType<VersionedLiveAdapter["resolveWorkReference"]>>;

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const MAX_SUPPORTED_RECORD_ID_CHARS = 1024;
const MAX_ENCODED_RECORD_KEY_CHARS = 4096;

function encodeTransactionalRecordKey(recordId: string | number): string | undefined {
  const supported =
    (typeof recordId === "string" &&
      recordId.length > 0 &&
      recordId.length <= MAX_SUPPORTED_RECORD_ID_CHARS) ||
    (typeof recordId === "number" && Number.isSafeInteger(recordId));
  if (!supported) return undefined;
  const encoded = JSON.stringify(recordId);
  return encoded.length <= MAX_ENCODED_RECORD_KEY_CHARS ? encoded : undefined;
}

/**
 * What a chat message's work link shows and where it opens, from the
 * engine's resolution of its reference. Work this workspace does not hold, or
 * no longer holds, opens nothing. `datasetPath` is the dataset.json of a data
 * Collection or record the link names, when this workspace has exactly one.
 */
export function workReferenceView(
  reference: string,
  resolution: WorkReferenceResolution | null,
  datasetPath: string | null = null,
  activeVersionId: string | null = null,
): WorkReferenceView {
  const unavailable: WorkReferenceView = { reference, kind: null, label: "", open: null };
  if (resolution?.status !== "found" || resolution.state === "deleted") return unavailable;
  const { target, path, title } = resolution;
  switch (target.kind) {
    case "chat":
      return {
        reference,
        kind: "chat",
        label: title ?? "",
        open: { to: "chat-channel", channel: target.channelId },
      };
    case "thread":
    case "message": {
      const open = {
        to: "chat" as const,
        thread: target.threadId,
        ...(target.channelId ? { channel: target.channelId } : {}),
        ...(target.kind === "message" ? { message: target.messageId } : {}),
      };
      return { reference, kind: target.kind, label: title ?? "", open };
    }
    case "app": {
      if (path === undefined) return unavailable;
      if (activeVersionId !== null && target.versionId !== activeVersionId) return unavailable;
      const folder = folderOf(path);
      return {
        reference,
        kind: "app",
        label: folder,
        open: folder ? { to: "app", path: folder } : null,
        ...(activeVersionId !== null ? { versionId: activeVersionId } : {}),
      };
    }
    case "file":
    case "documentRecord":
    case "documentCollection": {
      if (path === undefined) return unavailable;
      if (activeVersionId !== null && target.versionId !== activeVersionId) return unavailable;
      const kind =
        target.kind === "documentRecord"
          ? "record"
          : target.kind === "documentCollection"
            ? "collection"
            : target.kind;
      return {
        reference,
        kind,
        label: path,
        open: { to: kind === "collection" ? "collection" : "file", path },
        ...(activeVersionId !== null ? { versionId: activeVersionId } : {}),
      };
    }
    case "transactionalCollection":
      return datasetPath === null
        ? { reference, kind: "data", label: "", open: null }
        : {
            reference,
            kind: "data",
            label: folderOf(datasetPath),
            open: {
              to: "data",
              datasetPath,
              tableId: target.tableId,
              datasetId: target.datasetId,
            },
          };
    case "transactionalRecord": {
      if (datasetPath === null) return { reference, kind: "data", label: "", open: null };
      const recordKey = encodeTransactionalRecordKey(target.recordId);
      return {
        reference,
        kind: "data",
        label: folderOf(datasetPath),
        open: {
          to: "data",
          datasetPath,
          tableId: target.tableId,
          datasetId: target.datasetId,
          ...(recordKey !== undefined ? { recordKey } : {}),
        },
      };
    }
  }
}
