import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { WorkRecordId, type WorkReferenceView } from "@dohc/workspace-contracts/links";

type WorkReferenceResolution = Awaited<ReturnType<VersionedLiveAdapter["resolveWorkReference"]>>;

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/**
 * What a chat message's work link shows and where it opens, from the
 * engine's resolution of its reference. Work this workspace does not hold, or
 * no longer holds, opens nothing. `datasetPath` is the dataset.json of a data
 * Collection or record the link names, when this workspace has exactly one.
 * A received share gets a list's reference only when the relay lets this
 * person read the list, and opens it by its id, never by a path.
 */
export function workReferenceView(
  reference: string,
  resolution: WorkReferenceResolution | null,
  datasetPath: string | null = null,
  activeVersionId: string | null = null,
  shareView = false,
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
      if (shareView) {
        const open = { to: "data" as const, tableId: target.tableId, datasetId: target.datasetId };
        return { reference, kind: "data", label: "", open };
      }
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
      if (!WorkRecordId.safeParse(target.recordId).success) return unavailable;
      return {
        reference,
        kind: "data",
        label: folderOf(datasetPath),
        open: {
          to: "data",
          datasetPath,
          tableId: target.tableId,
          datasetId: target.datasetId,
          recordId: target.recordId,
        },
      };
    }
  }
}
