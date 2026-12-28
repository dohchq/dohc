import {
  isCanvasFile,
  isWorkCard,
  sameWidget,
  type Layout,
  type ArrangeCanvas,
  type CanvasSource,
} from "@dohc/workspace-contracts/canvas";
import { phonePageUrl } from "@dohc/workspace-contracts/browser-url";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import type { WorkTarget } from "@dohc/workspace-engine-client/daemon";
import {
  PHONE_WORK_REFERENCE_BATCH,
  phoneWire,
  type WorkDestination,
} from "@dohc/workspace-contracts/phone-reads";
import { currentAccountFeedCursor, hiddenFile, fileShown, threadShownByLog } from "./accountFeed";
import { badRequest, RelayError } from "./errors";
import type { PhoneApps } from "./phoneApps";
import { phoneFileChange } from "./phoneFileChanges";
import type { PhoneCollections } from "./phoneCollections";
import { hasDatasetAncestor } from "./phoneDocumentCollections";
import type { SyncRelayStorage } from "./storage";
import { collectionFilePaths } from "./storage/collectionFilePresence";
import type { StorageContext } from "./storage/context";
import { resolveWorkReferencesInWorkspace } from "./storage/workReferences";

export const PHONE_WORK_REFERENCES = "workReferences";

const REFERENCE = /^[A-Za-z0-9_-]{43}$/;
const COLLECTION_FILE = "/collection.yaml";

interface Reader {
  workspaceId: string;
  userId: string;
  ownerPhone: boolean;
  apps?: PhoneApps;
  collections?: PhoneCollections;
  args: unknown;
  authorize(): Promise<void>;
}

function parseReferences(args: unknown) {
  const fields = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
  const references = (fields as { references?: unknown }).references;
  const count = Array.isArray(references) ? references.length : 0;
  if (count === 0 || count > PHONE_WORK_REFERENCE_BATCH)
    throw badRequest(
      `Ask for 1 to ${PHONE_WORK_REFERENCE_BATCH} work references; this asked for ${count}.`,
    );
  const canvas = "canvas" in fields && fields.canvas === true;
  if (Object.keys(fields).length !== (canvas ? 2 : 1))
    throw badRequest("A work references read takes only `references` and optional `canvas: true`.");
  if (!(references as unknown[]).every((each) => typeof each === "string" && REFERENCE.test(each)))
    throw badRequest("Each work reference is 43 letters, digits, `-` or `_`.");
  return { references: [...new Set(references as string[])], canvas };
}

/**
 * Chat can link to a record's containing table. A canvas must resolve the placed source itself.
 */
function destination(
  storage: StorageContext,
  input: Reader,
  canvas: boolean,
  target: WorkTarget,
  path: string | null,
): WorkDestination {
  const { workspaceId, userId } = input;
  if (
    canvas &&
    (!input.ownerPhone ||
      !["file", "app", "transactionalCollection", "transactionalRecord"].includes(target.kind))
  )
    return null;
  switch (target.kind) {
    case "file":
    case "documentRecord":
      if (target.versionId !== "main" || !fileShown(path)) return null;
      return {
        kind: "file",
        path,
        ...(canvas && target.kind === "file"
          ? {
              objectId: target.objectId,
              ...phoneFileChange(storage, { workspaceId, userId, path, objectId: target.objectId }),
            }
          : {}),
      };
    case "documentCollection": {
      if (target.versionId !== "main" || !fileShown(path)) return null;
      const folder = path.slice(0, -COLLECTION_FILE.length);
      return path.endsWith(COLLECTION_FILE) &&
        folder !== "" &&
        !folder.split("/").some((part) => part.startsWith(".")) &&
        !hasDatasetAncestor(storage, workspaceId, folder)
        ? { kind: "documentCollection", path: folder }
        : null;
    }
    case "transactionalCollection":
    case "transactionalRecord": {
      if (canvas) {
        const { datasetId, tableId } = target;
        const recordId = target.kind === "transactionalRecord" ? target.recordId : undefined;
        const name = input.collections?.canvasTable(
          userId,
          workspaceId,
          datasetId,
          tableId,
          recordId,
        );
        if (!name) return null;
        return recordId === undefined
          ? { kind: "collection", datasetId, tableId, name }
          : { kind: "record", datasetId, tableId, name, recordId };
      }
      const paths = collectionFilePaths(storage, workspaceId, target.datasetId);
      return paths !== null &&
        paths.current !== null &&
        !hiddenFile(paths.approved) &&
        !hiddenFile(paths.current)
        ? { kind: "collection", datasetId: target.datasetId, tableId: target.tableId }
        : null;
    }
    case "thread":
    case "message":
      return threadShownByLog(storage, workspaceId, target.threadId)
        ? {
            kind: "thread",
            threadId: target.threadId,
            ...(target.kind === "message" ? { messageId: target.messageId } : {}),
          }
        : null;
    case "chat":
      return { kind: "chat" };
    case "app": {
      if (!canvas || target.versionId !== "main" || !fileShown(path)) return null;
      const slash = path.lastIndexOf("/");
      if (slash < 1 || !["app.publish.json", "index.html"].includes(path.slice(slash + 1)))
        return null;
      return input.apps?.canvasApp(userId, workspaceId, path.slice(0, slash)) ?? null;
    }
  }
}

/**
 * The phone's `workReferences` read: where each asked reference opens, for the workspace's owner. The work-reference
 * store authorizes each one as its other readers do, then the phone narrows it as every other phone read. Every refusal
 * answers the same null. A canvas read's cursor says which feed changes the answer is sure to hold.
 */
export async function runPhoneWorkReferences(storage: SyncRelayStorage, input: Reader) {
  const { references, canvas } = parseReferences(input.args);
  const context = storage as StorageContext;
  const cursor =
    canvas && input.ownerPhone ? currentAccountFeedCursor(storage, input.workspaceId) : undefined;
  const found = await resolveWorkReferencesInWorkspace(context, {
    workspaceId: input.workspaceId,
    references,
    reader: { kind: "user", userId: input.userId },
    recheck: input.authorize,
  });
  const answer = Object.fromEntries(
    references.map((reference) => {
      const read = found.get(reference);
      return [reference, read ? destination(context, input, canvas, read.target, read.path) : null];
    }),
  );
  await input.authorize();
  return { result: phoneWire("workReferences", { ok: true, references: answer }), cursor };
}

export type CanvasLibrary = {
  storage: SyncRelayStorage;
  phoneApps?: Pick<PhoneApps, "canvasApp">;
  phoneCollections?: Pick<PhoneCollections, "canvasTable">;
  serverUrl?: string;
};

// Bind the selected work in this workspace. Neither a path alone nor a client-supplied
// reference proves that the item still belongs in the owner's Library.
export async function canvasReferences(
  library: CanvasLibrary,
  userId: string,
  workspaceId: string,
  additions: ArrangeCanvas["additions"] = [],
  cards: Layout["cards"] = [],
) {
  const { storage } = library;
  const objectAt = (path: string) =>
    fileShown(path) && !isSharedWithMePath(path) && !isCanvasFile(path)
      ? storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path })
      : undefined;
  function target(source: Exclude<CanvasSource, { kind: "room" | "browser" }>): WorkTarget | null {
    if (source.kind === "table") {
      const { datasetId, tableId, recordId } = source;
      if (!library.phoneCollections?.canvasTable(userId, workspaceId, datasetId, tableId, recordId))
        return null;
      return recordId === undefined
        ? { kind: "transactionalCollection", datasetId, tableId }
        : { kind: "transactionalRecord", datasetId, tableId, recordId };
    }
    if (source.kind === "file")
      return objectAt(source.path) === source.objectId
        ? { kind: "file", versionId: "main", objectId: source.objectId }
        : null;
    const app = library.phoneApps?.canvasApp(userId, workspaceId, source.appRoot);
    if (
      app?.publicationId !== source.publicationId ||
      app.authorityRevision !== source.authorityRevision
    )
      return null;
    const objectId =
      objectAt(source.appRoot + "/app.publish.json") ?? objectAt(source.appRoot + "/index.html");
    return objectId ? { kind: "app", versionId: "main", objectId } : null;
  }
  const references = new Map<string, string>();
  const targets = new Map<string, WorkTarget>();
  const checks: Array<() => boolean> = [];
  for (const { id, source } of additions) {
    if (source.kind === "room") continue;
    if (source.kind === "browser") {
      if (!library.serverUrl || !phonePageUrl(new URL(source.url), library.serverUrl)) return null;
      continue;
    }
    const selected = target(source);
    if (!selected) return null;
    checks.push(() => JSON.stringify(target(source)) === JSON.stringify(selected));
    targets.set(id, selected);
  }
  // Desktop can give the same work another reference. Keep the one already on this widget.
  const placed = targets.size ? cards.filter(isWorkCard) : [];
  const defaults = placed
    .filter((c) => sameWidget(c, { reference: c.reference }))
    .map((c) => c.reference);
  for (const [id, selected] of targets) {
    const existing = placed.find((c) => c.id === id);
    try {
      const { reference } = await storage.makeWorkReference({
        workspaceId,
        reader: { kind: "user", userId },
        target: selected,
        // A record may disappear while other additions and the final sign-in check run.
        retainRecordCheck: (check) => checks.push(check),
        preferred: existing ? [existing.reference] : defaults,
        createdAtMs: Date.now(),
      });
      references.set(id, reference);
    } catch (error) {
      if (error instanceof RelayError && error.code === "not_found") return null;
      throw error;
    }
  }
  return { references, current: () => checks.every((check) => check()) };
}
