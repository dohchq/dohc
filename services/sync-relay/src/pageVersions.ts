import { asRecord } from "@dohc/workspace-core";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { currentAccountFeedCursor } from "./accountFeed";
import {
  assertOutsideCollection,
  parseMomentId,
  parseObjectId,
  validateAllowedFileWritePath,
} from "./accountFileWrites";
import { copyIsCurrent } from "./accountOperations";
import { badRequest } from "./errors";
import { untilAborted } from "./namedLiveFrameHost";
import { readPageHistory, type PageVersion } from "./pageVersionHistory";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";

export type PageVersionsOperation = "pageVersions" | "readPageVersion";
export const isPageVersionsOperation = (name: string): name is PageVersionsOperation =>
  name === "pageVersions" || name === "readPageVersion";

export type PageVersionsResult =
  | {
      readonly ok: true;
      /** Pass to `restorePageVersion`, which refuses once the page has changed since. */
      readonly headMomentId: string;
      readonly scanLimited: boolean;
      readonly versions: readonly PageVersion[];
    }
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly refusal: "not-found" | "restore-unavailable";
      readonly reason: string;
    };

export function parsePageVersionsArgs(operation: PageVersionsOperation, args: unknown) {
  const record = asRecord(args);
  const allowed =
    operation === "pageVersions" ? ["path", "objectId"] : ["path", "objectId", "momentId"];
  if (!record || Object.keys(record).some((key) => !allowed.includes(key)))
    throw badRequest(`the arguments do not fit ${operation}`);
  const { path } = validateAllowedFileWritePath(record.path, {
    allowSketch: false,
    checkDestination: false,
  });
  return {
    path,
    objectId: parseObjectId(record.objectId),
    momentId: operation === "readPageVersion" ? parseMomentId(record.momentId) : null,
  };
}

/** Earlier texts of a page on main, or one of them, from the server's copy with every computer off. */
export async function runPageVersions(
  server: { storage: SyncRelayStorage; copies: ServerCopies },
  input: {
    owner: string;
    workspaceId: string;
    operation: PageVersionsOperation;
    args: unknown;
    visitor: Extract<CopyVisitor, { reason: "account" }>;
    authorize(): Promise<void>;
  },
): Promise<{ result: PageVersionsResult; cursor: string }> {
  const { path, objectId, momentId } = parsePageVersionsArgs(input.operation, input.args);
  const { storage, copies } = server;
  const { workspaceId, visitor } = input;
  const { signal } = visitor;
  const authorize = () => untilAborted(input.authorize(), signal);
  const missing = {
    ok: false,
    refusal: "not-found",
    reason: "This page is no longer here.",
  } as const;
  return await copies.withServerCopy(input.owner, workspaceId, visitor, async (replica) => {
    await authorize();
    const cursor = currentAccountFeedCursor(storage, workspaceId);
    if (!copyIsCurrent(storage, replica)) await replica.sync(signal);
    await authorize();
    const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
    const read = async (): Promise<PageVersionsResult> => {
      await assertOutsideCollection(files, workspaceId, path, true);
      const history = await readPageHistory(files, { workspaceId, path, objectId, signal });
      if (!history) return missing;
      if (momentId === null)
        return {
          ok: true,
          headMomentId: history.head.momentId,
          scanLimited: history.scanLimited,
          versions: history.versions.map(({ momentId, savedAtMs }) => ({ momentId, savedAtMs })),
        };
      const version = history.versions.find((one) => one.momentId === momentId);
      const text =
        version && (await files.readTextBlob({ workspaceId, sha256: version.blobSha256 }));
      return typeof text === "string"
        ? { ok: true, text }
        : {
            ok: false,
            refusal: "restore-unavailable",
            reason: "This version is no longer available.",
          };
    };
    const result = await untilAborted(read(), signal);
    await authorize();
    copies.hold(visitor.userId, workspaceId);
    // The page can be moved or deleted while its history is read.
    const current = storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path });
    return { result: current === objectId ? result : missing, cursor };
  });
}
