import { prepareCollectionRecord } from "@dohc/automation-executor/collection-record-edits";
import { parseCollectionRecordIdentity, parseCollectionSchema } from "@dohc/workspace-contracts";
import { nameByteLength, truncateName } from "@dohc/workspace-contracts/names";
import { ShareUnavailableError, SharedFileReadOnlyError } from "@dohc/workspace-contracts/relay";
import { MAX_WORKSPACE_PATH_BYTES } from "@dohc/workspace-contracts/workspace-paths";
import type { CreateCollectionRecordPayload } from "../ipc/bridgeContract";
import type {
  ShareViewFiles,
  ShareViewFilesTarget,
  ResolvedShareViewFilesTarget,
} from "./shareViewFiles";
import { recordedShareSelector } from "./shareViewRecords";
import type { ShareViewSelector } from "./shareViewInfo";
import type { WorkspaceOperationLease } from "./workspaceAssets";
import type { CreationPartial } from "@dohc/cli/creation";

export interface LiveShareGrant {
  selector: ShareViewSelector;
}

export interface ReceivedRecordDraft {
  path: string;
  recordId: string;
  delivery: "pending" | "accepted" | "refused";
  reason?: string;
}

/** A record is journaled before any delivery. Retries reuse its file and journal position. */
export async function createReceivedShareRecord(
  input: CreateCollectionRecordPayload,
  host: {
    target: ShareViewFilesTarget;
    resolved: ResolvedShareViewFilesTarget;
    collectionPath: string;
    files: Pick<ShareViewFiles, "read" | "change">;
    checkAuthority(): Promise<LiveShareGrant | null>;
    recordStatus(path: string): Promise<{
      state: "pending" | "accepted" | "refused";
      originalRecordId?: string;
      reason?: string;
    } | null>;
    assertCurrent(): void;
    withLease<T>(work: (lease: WorkspaceOperationLease) => Promise<T>): Promise<T>;
    shareViewEdited(): void;
  },
): Promise<ReceivedRecordDraft | (CreationPartial & { retryName: string })> {
  const { resolved } = host;
  // A copy left by a membership is read-only, even when its old grant says Edit.
  const covers = (grant: ShareViewSelector | null) =>
    grant?.versionId === null &&
    !grant.wholeWorkspace &&
    grant.access === "edit" &&
    (grant.paths.some(
      (root) => host.collectionPath === root || host.collectionPath.startsWith(root + "/"),
    ) ||
      grant.collectionFolders?.includes(host.collectionPath) === true);
  if (resolved.ended || !resolved.shareId) throw new ShareUnavailableError();
  if (!covers(recordedShareSelector(resolved.grantedSelector))) {
    throw new SharedFileReadOnlyError("This Collection does not have Edit access.");
  }
  let name = input.name;
  let prepared = prepareCollectionRecord({ ...input, collectionPath: host.collectionPath });
  // A missing connection permits a local draft. A server refusal never does.
  const live = await host.checkAuthority();
  host.assertCurrent();
  if (live !== null && !covers(live.selector))
    throw new SharedFileReadOnlyError("This Collection does not have Edit access.");
  const schema = await host.files.read(host.target, {
    kind: "text",
    path: `${host.collectionPath}/collection.yaml`,
  });
  if (
    schema.kind !== "text" ||
    schema.truncated ||
    parseCollectionSchema(schema.text).status !== "valid"
  ) {
    throw new Error("This Collection does not have a current document schema.");
  }
  let existing: string | null = null;
  for (let suffix = 1; ; suffix++) {
    try {
      const read = await host.files.read(host.target, { kind: "text", path: prepared.path });
      existing =
        read.kind === "text" && !read.truncated
          ? (parseCollectionRecordIdentity(read.text) ?? "")
          : "";
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      existing = null;
    }
    host.assertCurrent();
    if (existing === null || input.recordId !== undefined) break;
    const ending = " " + (suffix + 1);
    // The retry name crosses the bridge (200 UTF-16 units) and, with .md,
    // must still fit one 255-byte component and the remaining workspace path.
    const available = Math.min(
      255,
      MAX_WORKSPACE_PATH_BYTES - nameByteLength(host.collectionPath + "/"),
    );
    const bytes = available - nameByteLength(ending + ".md");
    const stem = Array.from(input.name);
    while (stem.join("").length + ending.length > 200) stem.pop();
    name = (truncateName(stem.join(""), bytes) || truncateName("Untitled", bytes)) + ending;
    prepared = prepareCollectionRecord({
      ...input,
      collectionPath: host.collectionPath,
      recordId: prepared.recordId,
      name,
    });
  }
  const status = existing === null ? null : await host.recordStatus(prepared.path);
  const repaired =
    existing !== "" && status?.state === "accepted" && status.originalRecordId === input.recordId;
  if (existing !== null && existing !== input.recordId && !repaired) {
    throw new Error(`${prepared.path} already exists. Choose another record name.`);
  }
  if (existing === null) {
    const outcome = await host.withLease(async (lease) => {
      host.assertCurrent();
      return host.files.change(lease, host.target, {
        kind: "create",
        path: prepared.path,
        initialText: prepared.text,
      });
    });
    if (outcome.status !== "committed") {
      host.shareViewEdited();
      return {
        kind: "partial",
        created:
          outcome.status === "partial" &&
          outcome.effects.some(
            (effect) =>
              effect.path === prepared.path &&
              effect.before === "absent" &&
              effect.after === "present",
          )
            ? [prepared.path]
            : [],
        failedStage: "write",
        retryName: name,
        reason: outcome.message,
        retry: {
          mode: "resume",
          recordId: prepared.recordId,
          instruction:
            "Try again with the same record ID to check this draft without creating another record.",
        },
      };
    }
  }
  host.assertCurrent();
  host.shareViewEdited();
  return {
    path: prepared.path,
    recordId: repaired ? existing! : prepared.recordId,
    delivery: status?.state ?? "pending",
    ...(status?.reason ? { reason: status.reason } : {}),
  };
}
