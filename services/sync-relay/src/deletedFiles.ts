import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { asRecord } from "@dohc/workspace-core";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { currentAccountFeedCursor } from "./accountFeed";
import { copyIsCurrent } from "./accountOperations";
import {
  assertOutsideCollection,
  effectiveDelete,
  namesInUse,
  validateAllowedFileWritePath,
} from "./accountFileWrites";
import { badRequest, RelayError } from "./errors";
import { untilAborted } from "./namedLiveFrameHost";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";

const PAGE = 50;

export interface DeletedFile {
  readonly path: string;
  readonly objectId: string;
  /** What `restoreDeletedFile` restores from. */
  readonly deleteMomentId: string;
  readonly deletedAtMs: number;
  /** Why it can't be restored now: another file has its name, or its text wasn't kept. */
  readonly blocked?: "path-exists" | "restore-unavailable";
}

export interface DeletedFilesResult {
  readonly ok: true;
  readonly files: readonly DeletedFile[];
  /** Pass as `before` for older ones. A page can be empty and still have older ones. */
  readonly nextBefore: number | null;
}

export function parseDeletedFilesArgs(args: unknown): { before: number } {
  const record = asRecord(args);
  if (!record || Object.keys(record).some((key) => key !== "before"))
    throw badRequest("the arguments do not fit deletedFiles");
  const before = record.before === undefined ? Number.MAX_SAFE_INTEGER : record.before;
  if (typeof before !== "number" || !Number.isSafeInteger(before) || before < 1)
    throw badRequest("the arguments do not fit deletedFiles");
  return { before };
}

/** Whether the person could restore a page here at all: never a hidden path, nor inside a dataset. */
async function restorablePath(
  files: VersionedLiveAdapter,
  workspaceId: string,
  path: string,
  folders: Map<string, boolean>,
): Promise<boolean> {
  try {
    validateAllowedFileWritePath(path, { allowSketch: false, checkDestination: false });
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const known = folders.get(folder);
    if (known !== undefined) return known;
    folders.set(folder, false);
    await assertOutsideCollection(files, workspaceId, path, true);
    folders.set(folder, true);
    return true;
  } catch (error) {
    if (error instanceof RelayError && error.code === "bad_request") return false;
    throw error;
  }
}

/** Pages deleted from main, newest first, from the server's copy with every computer off. */
export async function runDeletedFiles(
  server: { storage: SyncRelayStorage; copies: ServerCopies },
  input: {
    owner: string;
    workspaceId: string;
    args: unknown;
    visitor: Extract<CopyVisitor, { reason: "account" }>;
    authorize(): Promise<void>;
  },
): Promise<{ result: DeletedFilesResult; cursor: string }> {
  const { before } = parseDeletedFilesArgs(input.args);
  const { storage, copies } = server;
  const { workspaceId, visitor } = input;
  const { signal } = visitor;
  const authorize = () => untilAborted(input.authorize(), signal);
  return await copies.withServerCopy(input.owner, workspaceId, visitor, async (replica) => {
    await authorize();
    const cursor = currentAccountFeedCursor(storage, workspaceId);
    if (!copyIsCurrent(storage, replica)) await replica.sync(signal);
    await authorize();
    const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
    const read = async (): Promise<DeletedFilesResult> => {
      const rows = storage.accountDeletedPageRows({ workspaceId, before, limit: PAGE });
      let inUse: ((path: string) => boolean) | undefined;
      const folders = new Map<string, boolean>();
      const found: DeletedFile[] = [];
      for (const { objectId } of rows) {
        signal.throwIfAborted();
        const moment = (await effectiveDelete(files, workspaceId, objectId, signal))?.moment;
        if (
          !moment ||
          liveDocumentKindForPath(moment.path) !== "richdoc" ||
          !(await restorablePath(files, workspaceId, moment.path, folders))
        )
          continue;
        inUse ??= await namesInUse(files, workspaceId);
        const blocked =
          !moment.beforePresent || moment.beforeContentKind !== "text" || !moment.beforeBlobSha256
            ? "restore-unavailable"
            : inUse(moment.path)
              ? "path-exists"
              : undefined;
        found.push({
          path: moment.path,
          objectId,
          deleteMomentId: moment.momentId,
          deletedAtMs: moment.recordedAtMs,
          ...(blocked && { blocked }),
        });
      }
      return {
        ok: true,
        files: found,
        nextBefore: rows.length === PAGE ? rows.at(-1)!.relaySeq : null,
      };
    };
    const result = await untilAborted(read(), signal);
    await authorize();
    copies.hold(visitor.userId, workspaceId);
    return { result, cursor };
  });
}
