import { RelayUnauthorizedError, type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { z } from "zod";
import type { LargeFileSync, LargeFileSyncResult } from "../ipc/bridgeContract";
import type { LargeFilesSent } from "./engineRelayClient";
import { relayRequest } from "./relayRequest";
import { MAX_CANVAS_FILE_BYTES } from "./workspaceEngineCaptureLimits";

type FileId = { versionId: string; objectId: string };
type FileCopy = { versionId: string; sha256: string; byteLength: number };
type LocalFile = FileId & FileCopy & { path: string; requiredCopy?: FileCopy };
type MissingFile = FileId & { reference: string };

function uploadVersion(file: LocalFile | MissingFile): string {
  return ("path" in file && file.requiredCopy?.versionId) || file.versionId;
}

const count = z.number().int().nonnegative();
const ServerFiles = z.object({
  accepted: z.boolean(),
  uploads: z.array(
    z.object({
      objectId: z.string(),
      versionId: z.string(),
      sha256: z.string(),
      byteLength: count.positive(),
      storedBytes: count,
    }),
  ),
  sent: z.array(z.string()),
  pending: z.array(z.string()).default([]),
  usage: z.object({ usedBytes: count, limitBytes: count }),
});
type Answer = z.infer<typeof ServerFiles> | "unsupported" | null;

// The relay accepts up to 50 objects in one version per request.
const MAX_ASKED = 50;
async function readServer(
  relay: SyncRelayConnection,
  workspaceId: string,
  versionId: string,
  ids: string[],
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const query = new URLSearchParams({ version: versionId });
  for (const id of ids) query.append("object", id);
  try {
    signal?.throwIfAborted();
    const response = await relayRequest({
      relay,
      path: `/sync/${encodeURIComponent(workspaceId)}/files?${query}`,
      init: { signal: signal ?? null },
      label: "Large files",
    });
    return ServerFiles.parse(await response.json());
  } catch (error) {
    if (error instanceof RelayUnauthorizedError) throw error;
    signal?.throwIfAborted();
    return (error as { status?: unknown }).status === 404 ? "unsupported" : null;
  }
}

/** Match the upload the sender actually needs next. A draft can still be waiting
 * on its starting copy. Refusals for unrelated edits or versions can outlive them. */
export async function readLargeFileSync(input: {
  workspaceId: string;
  files: { unsent: LocalFile[]; missing: MissingFile[] };
  lastSent: LargeFilesSent | undefined;
  relay: SyncRelayConnection | null;
  isCurrent?: () => boolean;
  signal?: AbortSignal;
}): Promise<LargeFileSyncResult> {
  const { unsent, missing } = input.files;
  const byVersion = new Map<string, Set<string>>();
  for (const file of [...missing, ...unsent]) {
    const versionId = uploadVersion(file);
    const ids = byVersion.get(versionId) ?? new Set<string>();
    ids.add(file.objectId);
    byVersion.set(versionId, ids);
  }
  const answers = new Map<string, Map<string, Answer>>();
  for (const [version, group] of byVersion) {
    const results = new Map<string, Answer>();
    answers.set(version, results);
    const ids = [...group];
    for (let i = 0; i < ids.length; i += MAX_ASKED) {
      const batch = ids.slice(i, i + MAX_ASKED);
      const result =
        input.relay && input.isCurrent?.() !== false
          ? await readServer(input.relay, input.workspaceId, version, batch, input.signal)
          : null;
      input.signal?.throwIfAborted();
      for (const id of batch) results.set(id, result);
    }
  }
  function status(file: LocalFile | MissingFile): LargeFileSync {
    const { objectId } = file;
    const versionId = uploadVersion(file);
    const answer = input.isCurrent?.() === false ? null : answers.get(versionId)?.get(objectId);
    const here = "path" in file;
    const copy = here ? (file.requiredCopy ?? file) : undefined;
    const needsParts = !copy || copy.byteLength > MAX_CANVAS_FILE_BYTES;
    const dependency =
      here && file.requiredCopy
        ? {
            requiredCopy:
              versionId === file.versionId
                ? ("starting-copy" as const)
                : ("other-version" as const),
          }
        : {};
    if (answer === "unsupported")
      return needsParts ? { state: "unsupported", ...dependency } : { state: "unknown" };
    if (!answer) return { state: "unknown" };
    if (!here && answer.sent.includes(objectId)) return { state: "sent" };
    if (!answer.accepted && needsParts) return { state: "unsupported", ...dependency };
    if (copy) {
      const refusal = input.lastSent?.refused?.find(
        (r) => r.versionId === versionId && r.objectId === objectId && r.sha256 === copy.sha256,
      );
      if (refusal?.code === "QUOTA_EXCEEDED")
        return {
          state: "no-room",
          byteLength: copy.byteLength,
          usage: answer.usage,
          ...dependency,
        };
      if (refusal) return { state: "refused", ...dependency };
    }
    const upload = answer.uploads.find(
      (u) =>
        u.versionId === versionId &&
        u.objectId === objectId &&
        (!copy || (u.sha256 === copy.sha256 && u.byteLength === copy.byteLength)),
    );
    if (upload && upload.storedBytes <= upload.byteLength)
      return {
        state: "moving",
        ...dependency,
        percent: Math.floor((100 * upload.storedBytes) / upload.byteLength),
      };
    return here || answer.pending.includes(objectId) ? { state: "waiting" } : { state: "unknown" };
  }
  return {
    files: unsent.map((file) => ({ path: file.path, sync: status(file) })),
    missing: missing.map((file) => ({ reference: file.reference, sync: status(file) })),
  };
}
