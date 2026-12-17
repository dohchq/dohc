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

/**
 * Who uploads to one Collection: the Owner with no App, an Owner's App,
 * another participant (another App, or a link's visitor), and the App the
 * Owner's agent drives, uploading as itself.
 */
export type AttachUploader = "owner" | "app" | "other" | "appAgent";
/** Who attaches: the uploaders, the Owner's agent with no App, and the Owner's agent through `appAgent`'s App. */
export type AttachCaller = AttachUploader | "agent";

/** A host's real doors for uploading a file and for a write that attaches it to a new record. */
export interface AttachHost {
  /** Uploads a small file and returns its id. */
  upload(uploader: AttachUploader, retryKey: string): Promise<string>;
  /** Runs a write that attaches `fileId`. Rejects when the host refuses the file. */
  attach(caller: AttachCaller, fileId: string, retryKey: string): Promise<{ replayed: boolean }>;
}

/**
 * The attach rule every host keeps: only the Owner, directly or through their
 * agent, attaches files others uploaded, staged or already attached. Every other
 * caller, an Owner's App and the Owner's agent through an App included,
 * attaches only its own uploads. Hosts give every refused file the same named
 * refusal, whether the file is another's or doesn't exist, and every caller
 * refused here also succeeds through the same door with its own file.
 */
export async function checkAttachRules(host: AttachHost): Promise<void> {
  let n = 0;
  const allowed = async (caller: AttachCaller, fileId: string) =>
    assert.equal((await host.attach(caller, fileId, `attach-${++n}`)).replayed, false);
  const refuses = (caller: AttachCaller, fileId: string) =>
    assert.rejects(host.attach(caller, fileId, `attach-${++n}`), /This file can't be attached\./);
  await refuses("app", "missing-file-0000000");
  await refuses("owner", "missing-file-0000000");
  // One retry key, so a host that shared retries across uploaders would hand back another's file.
  const app = await host.upload("app", "own");
  const otherOwn = await host.upload("other", "own");
  const agentApp = await host.upload("appAgent", "own");
  const owner = await host.upload("owner", "owner-staged");
  const other = await host.upload("other", "other-staged");
  const forOwner = await host.upload("app", "app-for-owner");

  // Staged uploads: an App, even the Owner's, attaches only its own.
  await refuses("app", owner);
  await refuses("app", other);
  await refuses("other", app);
  await refuses("appAgent", owner);
  await allowed("app", app);
  await allowed("other", otherOwn);
  await allowed("appAgent", agentApp);
  // The Owner, directly or through their agent, attaches anyone's.
  await allowed("owner", forOwner);
  await allowed("agent", other);

  // Attached files: an App attaches its own again, never another's, as an edit keeping it would.
  await refuses("app", otherOwn);
  await refuses("appAgent", app);
  await allowed("app", app);
  await allowed("owner", app);
  await allowed("agent", otherOwn);
}
