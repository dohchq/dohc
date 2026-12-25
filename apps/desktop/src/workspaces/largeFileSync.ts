import { type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { z } from "zod";
import type { LargeFileSync, LargeFileSyncResult } from "../ipc/bridgeContract";
import type { LargeFilesSent } from "./engineRelayClient";
import { relayRequest } from "./relayRequest";

const count = z.number().int().nonnegative();
const ServerFiles = z.object({
  uploads: z.array(z.object({ objectId: z.string(), byteLength: count, storedBytes: count })),
  // Of the objects asked for, those whose changes the server already has.
  sent: z.array(z.string()),
  usage: z.object({ usedBytes: count, limitBytes: count }),
});
type ServerFiles = z.infer<typeof ServerFiles>;

/** The server's limit for one request. */
const MAX_ASKED = 50;

/** Null when the server can't say now, and "unsupported" when it takes no files over 10 MB. */
async function readServer(
  relay: SyncRelayConnection,
  workspaceId: string,
  objectIds: readonly string[],
  signal: AbortSignal | undefined,
): Promise<ServerFiles | "unsupported" | null> {
  const query = objectIds.slice(0, MAX_ASKED).map((id) => `object=${encodeURIComponent(id)}`);
  try {
    const response = await relayRequest({
      relay,
      path: `/sync/${encodeURIComponent(workspaceId)}/files?${query.join("&")}`,
      init: { signal: signal ?? null },
      label: "Large files",
    });
    return ServerFiles.parse(await response.json());
  } catch (error) {
    signal?.throwIfAborted();
    return (error as { status?: unknown }).status === 404 ? "unsupported" : null;
  }
}

/**
 * What a card says about a file over 10 MB that isn't on every computer yet. Both computers
 * read it from the server, which knows how much of each file has arrived.
 */
export async function readLargeFileSync(input: {
  workspaceId: string;
  /** What this computer has to send, and the widgets whose file never reached it. */
  files: {
    unsent: { path: string; objectId: string; byteLength: number }[];
    missing: { reference: string; objectId: string }[];
  };
  /** How the last try to send large files ended, if there was one. */
  lastSent: LargeFilesSent | undefined;
  relay: SyncRelayConnection;
  signal?: AbortSignal;
}): Promise<LargeFileSyncResult> {
  const { unsent, missing } = input.files;
  if (unsent.length + missing.length === 0) return { files: [], missing: [] };
  const answer = await readServer(
    input.relay,
    input.workspaceId,
    missing.map(({ objectId }) => objectId),
    input.signal,
  );
  const server = answer === "unsupported" ? null : answer;
  const uploading = (objectId: string): LargeFileSync | undefined => {
    const upload = server?.uploads.find((upload) => upload.objectId === objectId);
    return (
      upload && {
        state: "moving",
        percent: Math.floor((100 * upload.storedBytes) / Math.max(1, upload.byteLength)),
      }
    );
  };
  const { lastSent } = input;
  const here = ({ objectId, byteLength }: (typeof unsent)[number]): LargeFileSync => {
    if (lastSent?.accepted === false) return { state: "unsupported" };
    const refusal = lastSent?.refused.find((file) => file.objectId === objectId);
    if (refusal?.code === "QUOTA_EXCEEDED")
      return { state: "no-room", byteLength, ...(server ? { usage: server.usage } : {}) };
    if (refusal) return { state: "refused" };
    return uploading(objectId) ?? { state: "waiting" };
  };
  const elsewhere = ({ objectId }: (typeof missing)[number]): LargeFileSync => {
    if (answer === "unsupported") return { state: "unsupported" };
    if (server?.sent.includes(objectId)) return { state: "sent" };
    return uploading(objectId) ?? { state: "waiting" };
  };
  return {
    files: unsent.map((file) => ({ path: file.path, sync: here(file) })),
    missing: missing.map((file) => ({ reference: file.reference, sync: elsewhere(file) })),
  };
}
