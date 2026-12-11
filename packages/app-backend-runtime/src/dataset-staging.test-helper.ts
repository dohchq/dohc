import assert from "node:assert/strict";
import { APP_BACKEND_OPERATION_FILES } from "@dohc/security-contract/app-backend";
import { STAGED_FILE_SWEEP } from "./dataset-blobs";

/** A host's real upload door, for two participants of one Collection. */
export interface StagingHost {
  /** Uploads one of two different small files as participant 0 or 1. */
  upload(participant: 0 | 1, retryKey: string, file: 0 | 1): Promise<{ replayed: boolean }>;
  /** Moves the host's clock more than a day ahead. Participant 0 must still be able to upload. */
  expire(): void;
  /** Adds `count` expired unsubmitted uploads of another participant, ahead of participant 0's in the host's own order. */
  crowd(count: number): void;
}

/**
 * The staging rules every host keeps: each participant has its own cap on
 * unsubmitted uploads, a retry replays even at the cap, a retry key reused for
 * another file is refused, uploads that expire free the cap, and a participant's
 * own expired upload is cleaned up before others'.
 */
export async function checkStagingRules(
  host: StagingHost,
  refused: { pending: RegExp; retryKey: RegExp },
): Promise<void> {
  for (let i = 0; i < APP_BACKEND_OPERATION_FILES; i++) await host.upload(0, `a-${i}`, 0);
  await assert.rejects(host.upload(0, "a-full", 0), refused.pending);
  assert.equal((await host.upload(0, "a-0", 0)).replayed, true);
  await assert.rejects(host.upload(0, "a-0", 1), refused.retryKey);
  assert.equal((await host.upload(1, "b-0", 0)).replayed, false);
  host.expire();
  assert.equal((await host.upload(0, "a-full", 0)).replayed, false);
  // More than an upload's cleanups reach, even when a host also cleans up before it reads the bytes.
  host.expire();
  host.crowd(2 * STAGED_FILE_SWEEP);
  assert.equal((await host.upload(0, "a-full", 1)).replayed, false);
}
