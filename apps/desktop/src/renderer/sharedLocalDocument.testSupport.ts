import { vi } from "vitest";
import { documentVersionKey } from "./documentVersionKey";
import { acquireSharedLocalDocument } from "./sharedLocalDocument";

// A plain-text file as FileInspector hands it to its editor.
export function localFileProps(
  releases: Array<() => void>,
  workspaceId: string,
  path: string,
  body: string,
  contentHash = `${path}-hash`,
  reopenKey?: number,
) {
  const { buffer, release } = acquireSharedLocalDocument(
    documentVersionKey(workspaceId, path, reopenKey),
  );
  releases.push(release);
  const contentReadTicket = buffer.beginRead();
  buffer.initializeRead(body, contentHash, contentReadTicket);
  return {
    workspaceId,
    path,
    body,
    contentHash,
    contentReadTicket,
    contentRequestId: 1,
    latestContentRequestId: 1,
    switchReadPending: false,
    switchUnresyncedRef: { current: false },
    refreshAfterConflict: vi.fn(),
    localBuffer: buffer,
  };
}
