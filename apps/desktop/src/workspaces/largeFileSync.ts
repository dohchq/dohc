import { RelayUnauthorizedError, type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { z } from "zod";
import type { LargeFileSync, LargeFileSyncResult } from "../ipc/bridgeContract";
import type { LargeFilesSent } from "./engineRelayClient";
import { relayRequest } from "./relayRequest";

type FileId = { versionId: string; objectId: string };
type LocalFile = FileId & { path: string; sha256: string; byteLength: number };
type MissingFile = FileId & { reference: string };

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

/** Match status to the current bytes. A refusal for an earlier edit or a
 * different version can outlive that edit in the last sync result. */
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
  for (const { versionId, objectId } of [...missing, ...unsent]) {
    const ids = byVersion.get(versionId) ?? new Set<string>();
    ids.add(objectId);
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
    const { objectId, versionId } = file;
    const answer = input.isCurrent?.() === false ? null : answers.get(versionId)?.get(objectId);
    const here = "path" in file;
    if (answer === "unsupported") return { state: "unsupported" };
    if (!answer) return { state: "unknown" };
    if (!here && answer.sent.includes(objectId)) return { state: "sent" };
    if (!answer.accepted) return { state: "unsupported" };
    if (here && input.lastSent?.accepted) {
      const refusal = input.lastSent.refused.find(
        (r) => r.versionId === versionId && r.objectId === objectId && r.sha256 === file.sha256,
      );
      if (refusal?.code === "QUOTA_EXCEEDED")
        return { state: "no-room", byteLength: file.byteLength, usage: answer.usage };
      if (refusal) return { state: "refused" };
    }
    const upload = answer.uploads.find(
      (u) =>
        u.versionId === versionId &&
        u.objectId === objectId &&
        (!here || (u.sha256 === file.sha256 && u.byteLength === file.byteLength)),
    );
    if (upload && upload.storedBytes <= upload.byteLength)
      return {
        state: "moving",
        percent: Math.floor((100 * upload.storedBytes) / upload.byteLength),
      };
    return here || answer.pending.includes(objectId) ? { state: "waiting" } : { state: "unknown" };
  }
  return {
    files: unsent.map((file) => ({ path: file.path, sync: status(file) })),
    missing: missing.map((file) => ({ reference: file.reference, sync: status(file) })),
  };
}
