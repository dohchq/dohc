import { posix } from "node:path";
import { DATASET_DESCRIPTOR_FILENAME } from "@dohc/security-contract/dataset";
import { durableBatch, DURABLE_BATCH_ITEMS } from "@dohc/automation-executor/durable-batch";
import type { StopAndRestoreResult } from "../ipc/bridgeContract";
import { restoreReceiptOf, UnconfirmedRestoreError } from "./restoreWriteIdentity";
import { livePageTitle, sharedLiveRestoreDetail } from "../ipc/errorWords";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import type { WorkspacePolicyPath } from "@dohc/security-contract/effective-policy";
import type { KeptAutomationField } from "@dohc/automation-executor/collection-automations";
import type { SharedReversalsSchema } from "@dohc/workspace-contracts/shared-file-settlement";
import type { z } from "zod";
import { definitionHash } from "@dohc/automation-executor/automation-plan";
import { sendsMessages } from "@dohc/automation-executor/collection-automation-run";

// Stop and restore (ADR 0013): after the owner stops a person they shared
// with, or ends an Edit share link, put back each file it wrote directly,
// from the relay's ledger of its direct writes. A file goes back to its version before the
// person's first direct write, through the same restore as History, so each
// keeps Undo. A file anyone else changed after that first write is listed
// for the owner to check, never overwritten, and the restore checks again,
// inside the engine's own queue, that the file is still as it was read. A
// Collection the person created goes, unless anyone else's files remain in
// it once the person's are gone.
// Runs of the automation definitions the person wrote are undone where this
// computer's run history holds them, and on the owner's self-hosted server.
// What cannot be undone is said, never
// hidden: messages those automations sent, changes Undo leaves, and runs
// another computer's history holds.

const LIVE_STOP_STILL_WAITING =
  "dohc is waiting for the server to stop live editing for this page and will keep trying. When it stops, restore it again.";
const LIVE_EDITS_KEPT = "Check Notices for them, then restore it again.";
const SCHEMA_FILE = "collection.yaml";
const AUTOMATIONS_FILE = "automations.yaml";

/** One file a direct write changed, as the relay's ledger names it. */
export interface DirectWriteFile {
  path: string;
  objectId: string;
  momentId: string;
  created: boolean;
  /** The relay's public identity for this direct write's link participant. */
  publicPrincipalId?: string;
}

type Restored = Extract<StopAndRestoreResult, { status: "restored" }>;
export type ReviewFile = Restored["review"][number];
export type RestoreReceipt = Restored["restored"][number];

export interface StopAndRestoreDependencies {
  recordDefinitions?(
    definitions: ReadonlyArray<{ collectionPath: string; id: string; definitionHash: string }>,
  ): Promise<void>;
  recordRestoreIntents?(momentIds: readonly string[]): Promise<void>;
  recordRestores?(
    receipts: readonly RestoreReceipt[],
    originalMomentIds: readonly string[],
  ): Promise<void>;
  recordedRestores?: readonly RestoreReceipt[];
  pendingRestoreIds?: readonly string[];
  findRestoreReceipt?(momentId: string, requestId: string): Promise<RestoreReceipt | null>;
  /** Whether the keyed restore that recorded `restoredMomentId` reached disk. */
  publicationApplied?(restoredMomentId: string, requestId: string): Promise<boolean>;
  /** The saved session's stable request key, when retrying unjournaled writes. */
  replayRequestId?(momentId: string): string;
  /** A moment, `protected` when its contents are protected here, or null while it has not arrived. */
  moment(momentId: string): Promise<VersionedTextMoment | "protected" | null>;
  /** Throws when the window that asked has left the workspace. */
  assertCurrent(): void;
  reviewPath?(path: string): string | null;
  /** The ids of a file's moments after `momentId`, newest first. */
  momentsAfter(objectId: string, momentId: string): Promise<string[]>;
  /**
   * History's restore to before `momentId`, only while the file's newest
   * moment is still `expectedHeadMomentId`, and, for `aloneInFolder`, only
   * while nothing else is in its folder. The engine's expected refusals are
   * answers; any other failure throws.
   */
  restore(
    momentId: string,
    expectedHeadMomentId: string,
    aloneInFolder: boolean,
  ): Promise<
    | { kind: "restored"; receipt: RestoreReceipt }
    | { kind: "changed" }
    | { kind: "folder-in-use" }
    // "shared-live": a shared live file, which the review names in History's words.
    // "live-page-owned": a page this computer has live editing on.
    | {
        kind: "refused";
        detail: string;
        refusal?: "synced-deletion" | "shared-live" | "live-page-owned";
      }
    // History's rules could not be read; `unreadable` names what to fix.
    | { kind: "rules-unreadable"; unreadable: WorkspacePolicyPath[] }
  >;
  /**
   * The owner's Stop live editing for the page `objectId` at `path`, as Live
   * documents runs it. "stopped": every live edit is in the file. "kept": it stopped
   * and kept edits the file does not have. "waiting": dohc keeps the Stop
   * and sends it again. Any other refusal throws.
   */
  stopLiveEditing?(path: string, objectId: string): Promise<"stopped" | "kept" | "waiting">;
  /** The names in a workspace folder, or none when it is gone. */
  folderEntries(path: string): Promise<string[]>;
  removeEmptyFolder(path: string): Promise<void>;
  /** Runs undone and left, and fields kept at a later value or on records that left their Collection. */
  undoRuns(
    definitions: ReadonlyArray<{ collectionPath: string; id: string; definitionHash: string }>,
  ): Promise<Omit<UndoneRuns, "errorMessage">>;
}

export interface UndoneRuns {
  sharedReversals?: z.infer<typeof SharedReversalsSchema>;
  undone: number;
  left: number;
  keptFields: KeptAutomationField[];
  missing: number;
  otherKept: number;
  errorMessage: string | null;
}

/** Undoing runs stopped part way: what it undid before it stopped. */
export class UndoRunsStopped extends Error {
  constructor(
    message: string,
    readonly runs: UndoneRuns,
  ) {
    super(message);
  }
}

interface Written {
  first: DirectWriteFile;
  last: DirectWriteFile;
  all: DirectWriteFile[];
  moments: Map<string, VersionedTextMoment>;
}

type Content = { sha256: string | undefined; text: string } | null;

function contentBefore(moment: VersionedTextMoment): Content {
  const before = moment.payload.before;
  return before ? { sha256: before.sha256, text: before.text } : null;
}

function contentNow(head: VersionedTextMoment | null): Content {
  if (head === null || head.operation === "delete") return null;
  return { sha256: head.payload.after.sha256, text: head.payload.after.text };
}

function sameContent(left: Content, right: Content): boolean {
  if (left === null || right === null) return left === right;
  if (left.sha256 !== undefined && right.sha256 !== undefined) return left.sha256 === right.sha256;
  return left.text === right.text;
}

/**
 * The valid automations in an automations.yaml text, by "<definition hash>
 * <automation id>", each with whether it sends messages.
 */
function definitionsIn(text: string | null): Map<string, boolean> {
  const parsed = text === null ? null : parseAutomationsFile(text);
  if (parsed?.status !== "read") return new Map();
  return new Map(
    parsed.entries.flatMap((entry) =>
      entry.status === "valid"
        ? [
            [
              `${definitionHash(entry.automation)} ${entry.automation.id}`,
              sendsMessages(entry.automation),
            ] as const,
          ]
        : [],
    ),
  );
}

function isCollectionDescriptor(name: string): boolean {
  return name === SCHEMA_FILE || name === DATASET_DESCRIPTOR_FILENAME;
}

// Automations first, so none of the person's runs again, and a schema last.
function restoreOrder(entry: { first: DirectWriteFile }): number {
  const name = posix.basename(entry.first.path);
  return name === AUTOMATIONS_FILE ? 0 : isCollectionDescriptor(name) ? 2 : 1;
}

function isCreatedSchema(entry: Written): boolean {
  return entry.first.created && isCollectionDescriptor(posix.basename(entry.first.path));
}

/**
 * Restores what a person wrote directly. `files` are every file of their
 * direct writes, oldest first. Answers `waiting`, restoring nothing, while
 * this computer has not received all of them. A failure part way answers
 * what was already restored, with the failure.
 */
export async function restoreDirectWrites(
  dependencies: StopAndRestoreDependencies,
  files: readonly DirectWriteFile[],
): Promise<StopAndRestoreResult> {
  const objects = new Map<string, Written>();
  for (const file of files) {
    const seen = objects.get(file.objectId);
    if (seen) {
      seen.last = file;
      seen.all.push(file);
    } else {
      objects.set(file.objectId, { first: file, last: file, all: [file], moments: new Map() });
    }
  }

  // Everything must be here before anything changes. A file whose contents
  // are protected here cannot be restored here, so it goes to review.
  const review = new Map<string, ReviewFile>();
  type Receipt = { receipt: RestoreReceipt; originalMomentId: string; folder?: string };
  // Reserve each intent's place before checking files. Review-only paths are
  // checked last, but Undo needs the original write order across both passes.
  const recovered = new Map<string, Receipt | undefined>(
    dependencies.pendingRestoreIds?.map((id) => [id, undefined]),
  );
  const known = new Set(dependencies.recordedRestores?.map((receipt) => receipt.restoredMomentId));
  const recoveredFolders = new Set<string>();
  // A protected automations.yaml hides which automations they changed, so
  // their runs are neither found nor undone; the file's review says so.
  let protectedAutomations = false;
  // `theirs`: their own changes are protected, not only a later one.
  const refuseProtected = (path: string, theirs: boolean) => {
    const automations = theirs && posix.basename(path) === AUTOMATIONS_FILE;
    protectedAutomations ||= automations;
    review.set(path, {
      path,
      reason: "restore-refused",
      detail: automations
        ? "Its contents are protected here, so dohc could not read its automations or undo their runs. Restore it from its History, and undo their runs from its Collection's run history."
        : "Its contents are protected. Restore it from its History.",
    });
  };
  const written: Written[] = [];
  for (const entry of objects.values()) {
    const retained = dependencies.reviewPath?.(entry.last.path);
    if (retained) {
      review.set(entry.last.path, {
        path: entry.last.path,
        reason: "restore-refused",
        detail:
          posix.basename(entry.last.path) === AUTOMATIONS_FILE
            ? `${retained.replace(/\.$/, "")}. Runs from this file's automations were kept.`
            : retained,
      });
      protectedAutomations ||= posix.basename(entry.last.path) === AUTOMATIONS_FILE;
      continue;
    }
    let readable = true;
    for (const file of entry.all) {
      const moment = await dependencies.moment(file.momentId);
      if (moment === null) return { status: "waiting" };
      if (moment === "protected") readable = false;
      else entry.moments.set(file.momentId, moment);
    }
    if (readable) written.push(entry);
    else refuseProtected(entry.last.path, true);
  }

  // A file goes back only when every moment after the person's first one is
  // theirs. One already as it was before them, such as after an earlier
  // try, is passed over; any other goes to review.
  const restorable: Array<{ entry: Written; head: string }> = [];
  const laterReader = () => {
    const laterMoments = new Map<string, VersionedTextMoment | "protected">();
    return async (id: string) => {
      const kept = laterMoments.get(id);
      if (kept !== undefined) return kept;
      const later = await dependencies.moment(id);
      if (later !== null) laterMoments.set(id, later);
      return later;
    };
  };
  // The file's newest moment when it goes back; null when passed over or listed for review.
  // After `stoppedLive`, the review says live editing is off and how to turn it back on.
  const headIfAllTheirs = async (
    entry: Written,
    after: readonly string[],
    readLater: ReturnType<typeof laterReader>,
    stoppedLive = false,
  ): Promise<{ head: string } | "waiting" | null> => {
    const theirs = new Set(entry.all.map((file) => file.momentId));
    let snapshotHead = entry.first.momentId;
    for (const id of after) {
      const later = await readLater(id);
      if (later === null) return "waiting";
      if (later === "protected" || !later.syncRecordOnly) {
        snapshotHead = id;
        break;
      }
    }
    const creator = entry.moments.get(entry.first.momentId)!.authors;
    const sameRecipient = (moment: VersionedTextMoment) => {
      if (
        creator?.length !== 1 ||
        !moment.authors?.length ||
        moment.authors.some((author) => author.kind === "unattributed")
      )
        return false;
      const original = creator[0]!;
      // Settlement exports keep their native IDs but encode "ydoc" as "local-file".
      const liveSettlement =
        moment.metadata.origin === "ydoc" ||
        (moment.metadata.origin === "local-file" &&
          /^moment-ydoc-(?:apply-)?[a-fA-F0-9]{64}$/u.test(moment.id));
      return moment.authors.every((author) =>
        original.kind === "named"
          ? (author.kind === "named" && author.userId === original.userId) ||
            (liveSettlement &&
              author.kind === "human" &&
              author.relayConfirmed === true &&
              author.humanId === original.userId)
          : original.kind === "link" &&
            "principalId" in original &&
            author.kind === "link" &&
            ("publicPrincipalId" in author
              ? entry.first.publicPrincipalId !== undefined &&
                author.publicPrincipalId === entry.first.publicPrincipalId
              : author.grantId === original.grantId && author.principalId === original.principalId),
      );
    };
    let changedBy: string | undefined;
    let allTheirs = true;
    for (const id of after) {
      if (theirs.has(id)) continue;
      const later = await readLater(id);
      if (later === null) return "waiting";
      if (
        later !== "protected" &&
        later.syncRecordOnly &&
        !later.authors?.some((author) => author.kind === "unattributed")
      ) {
        const head = entry.moments.get(snapshotHead) ?? (await readLater(snapshotHead));
        if (
          !later.authors?.length ||
          (head !== null &&
            head !== "protected" &&
            later.payload.after.path === head.payload.after.path &&
            sameContent(contentNow(later), contentNow(head)))
        )
          continue;
      }
      // Opening a live document can settle its unchanged seed without an author.
      if (
        later !== "protected" &&
        later.operation === "write" &&
        !later.authors?.length &&
        later.payload.before?.path === later.payload.after.path &&
        sameContent(contentBefore(later), contentNow(later))
      )
        continue;
      if (later !== "protected" && sameRecipient(later)) continue;
      allTheirs = false;
      const author =
        later !== "protected" && later.authors?.length === 1 ? later.authors[0] : undefined;
      changedBy =
        later !== "protected" && later.authors?.some((author) => author.kind === "unattributed")
          ? "An unrecorded author"
          : author?.kind === "automation"
            ? "An automation"
            : author?.kind === "human"
              ? `Person ${author.humanId}`
              : author?.kind === "named"
                ? `Person ${author.userId}`
                : author?.kind === "agent"
                  ? `Agent ${author.agentId}`
                  : author?.kind === "link"
                    ? "Another share link participant"
                    : "Another author";
      break;
    }
    if (allTheirs) return { head: after[0] ?? entry.first.momentId };
    const head = entry.moments.get(snapshotHead) ?? (await readLater(snapshotHead));
    if (head === "protected") {
      refuseProtected(entry.last.path, false);
      return null;
    }
    if (sameContent(contentBefore(entry.moments.get(entry.first.momentId)!), contentNow(head)))
      return null;
    const path = head !== null && head.operation !== "delete" ? head.path : entry.last.path;
    review.set(
      path,
      stoppedLive
        ? {
            path,
            reason: "restore-refused",
            detail:
              `dohc stopped live editing for "${path}" and kept it, because ${changedBy ?? "another author"} changed it too.\nTo edit it live again, run dohc document resume "${path}", or ask your agent to.`.slice(
                0,
                500,
              ),
          }
        : { path, reason: "changed-since", changedBy },
    );
    return null;
  };
  let pendingError: UnconfirmedRestoreError | undefined;
  const lookup = async (momentId: string, requestId: string) => {
    try {
      return (await dependencies.findRestoreReceipt?.(momentId, requestId)) ?? null;
    } catch (error) {
      if (!(error instanceof UnconfirmedRestoreError)) throw error;
      pendingError ??= error;
      return null;
    }
  };
  const unchecked = new Set(recovered.keys());
  for (const entry of written) {
    const after = await dependencies.momentsAfter(entry.first.objectId, entry.first.momentId);
    const readLater = laterReader();
    const requestId = dependencies.replayRequestId?.(entry.first.momentId);
    if (requestId) {
      unchecked.delete(entry.first.momentId);
      let receipt: RestoreReceipt | null = null;
      let superseded = false;
      for (const id of after) {
        const later = await readLater(id);
        if (later === null) return { status: "waiting" };
        if (later !== "protected")
          receipt = restoreReceiptOf(later, entry.moments.get(entry.first.momentId)!, requestId);
        if (receipt) break;
        if (later === "protected" || !later.syncRecordOnly) superseded = true;
      }
      if (
        receipt &&
        !(await dependencies.publicationApplied?.(receipt.restoredMomentId, requestId))
      ) {
        // The History snapshot already has the old content. It cannot prove the disk
        // write succeeded. Keep the intent unless a newer snapshot needs review.
        if (!superseded) {
          pendingError ??= new UnconfirmedRestoreError(receipt.path);
          continue;
        }
        receipt = null;
      } else if (
        !receipt &&
        entry.moments.get(entry.first.momentId)!.payload.before?.contentKind === "binary"
      ) {
        receipt = await lookup(entry.first.momentId, requestId);
      }
      if (receipt) {
        const folder = isCreatedSchema(entry) ? posix.dirname(entry.first.path) : undefined;
        if (known.has(receipt.restoredMomentId)) {
          if (folder) recoveredFolders.add(folder);
        } else
          recovered.set(entry.first.momentId, {
            receipt: { ...receipt, ...(entry.first.created ? { removed: true } : {}) },
            originalMomentId: entry.first.momentId,
            folder,
          });
        continue;
      }
    }
    const found = await headIfAllTheirs(entry, after, readLater);
    if (found === "waiting") return { status: "waiting" };
    if (found !== null) restorable.push({ entry, head: found.head });
  }

  // A review refusal blocks new writes. It cannot tell us whether an earlier
  // attempt reached disk, even if the file is no longer in the relay ledger.
  for (const originalMomentId of unchecked) {
    const requestId = dependencies.replayRequestId?.(originalMomentId);
    if (!requestId) continue;
    const receipt = await lookup(originalMomentId, requestId);
    if (receipt && !known.has(receipt.restoredMomentId))
      recovered.set(originalMomentId, { receipt, originalMomentId });
  }

  // The automations the person wrote: in each of their writes, each
  // definition the file held after it and not before it.
  const definitions: Array<{ collectionPath: string; id: string; definitionHash: string }> = [];
  const seen = new Set<string>();
  let messages = false;
  for (const entry of written) {
    if (posix.basename(entry.first.path) !== AUTOMATIONS_FILE) continue;
    for (const file of entry.all) {
      const moment = entry.moments.get(file.momentId)!;
      const folder = posix.dirname(file.path);
      const before = definitionsIn(moment.payload.before?.text ?? null);
      for (const [key, sends] of definitionsIn(moment.payload.after.text)) {
        if (before.has(key) || seen.has(`${folder}/${key}`)) continue;
        seen.add(`${folder}/${key}`);
        messages ||= sends;
        // The hash has no spaces; an automation id may.
        const split = key.indexOf(" ");
        definitions.push({
          collectionPath: folder,
          id: key.slice(split + 1),
          definitionHash: key.slice(0, split),
        });
      }
    }
  }

  restorable.sort((left, right) => restoreOrder(left.entry) - restoreOrder(right.entry));
  // A page they created goes even while it has live editing on. The owner's
  // Stop ends live editing first and writes its edits into the file, so the
  // file is checked again before the one retry: a later change by anyone
  // else, or edits the Stop kept outside the file, keep the page for review.
  const stopLiveEditingThenRestore = async (entry: Written, refusal: string) => {
    const path = entry.last.path;
    const kept = `dohc stopped live editing for "${path}" and kept edits that aren't in its file\n${LIVE_EDITS_KEPT}`;
    const keep = (detail: string) => {
      review.set(path, { path, reason: "restore-refused", detail: detail.slice(0, 500) });
      return null;
    };
    let stopped: "stopped" | "kept" | "waiting";
    try {
      stopped = await dependencies.stopLiveEditing!(path, entry.first.objectId);
    } catch (error) {
      dependencies.assertCurrent();
      console.warn("[desktop] Stop and restore could not stop live editing:", error);
      return keep(refusal);
    }
    dependencies.assertCurrent();
    if (stopped === "waiting")
      return keep(`${livePageTitle(path, "restore")}\n${LIVE_STOP_STILL_WAITING}`);
    if (stopped === "kept") return keep(kept);
    const after = await dependencies.momentsAfter(entry.first.objectId, entry.first.momentId);
    const found = await headIfAllTheirs(entry, after, laterReader(), true);
    if (found === "waiting")
      return keep(`dohc stopped live editing for "${path}"\nRestore it again in a moment.`);
    if (found === null) return null;
    dependencies.assertCurrent();
    const retried = await dependencies.restore(
      entry.first.momentId,
      found.head,
      isCreatedSchema(entry),
    );
    // A release the engine deferred still holds the page, with its edits outside the file.
    return retried.kind === "refused" && retried.refusal === "live-page-owned"
      ? keep(kept)
      : retried;
  };
  const restored: RestoreReceipt[] = [];
  const receipts = durableBatch<Receipt>(async (batch) => {
    await dependencies.recordRestores?.(
      batch.map((item) => item.receipt),
      batch.map((item) => item.originalMomentId),
    );
    restored.push(...batch.map((item) => item.receipt));
    for (const item of batch) if (item.folder) await dependencies.removeEmptyFolder(item.folder);
  });
  const removeRecoveredFolders = async () => {
    for (const folder of recoveredFolders) await dependencies.removeEmptyFolder(folder);
    recoveredFolders.clear();
  };
  let runs: Omit<UndoneRuns, "errorMessage"> = {
    undone: 0,
    left: 0,
    keptFields: [],
    missing: 0,
    otherKept: 0,
  };
  let step: "files" | "runs" = "files";
  const done = (message: string | null): Restored => ({
    status: "restored",
    restored,
    review: [...review.values()].sort((left, right) => left.path.localeCompare(right.path)),
    runsUndone: runs.undone,
    runsLeft: runs.left,
    runChangesKept: runs.keptFields.length + runs.missing + runs.otherKept,
    keptFields: runs.keptFields,
    fieldsMissing: runs.missing,
    ...(runs.sharedReversals?.length ? { sharedReversals: runs.sharedReversals } : {}),
    wroteAutomations: definitions.length > 0 || protectedAutomations,
    sendsMessages: messages,
    unfinished: message === null ? null : { step, message },
  });
  try {
    await dependencies.recordDefinitions?.(definitions);
    for (const receipt of recovered.values()) if (receipt) await receipts.add(receipt);
    await receipts.flush();
    if (pendingError) return done(pendingError.message);
    for (let start = 0; start < restorable.length; start += DURABLE_BATCH_ITEMS) {
      const batch = restorable.slice(start, start + DURABLE_BATCH_ITEMS);
      await dependencies.recordRestoreIntents?.(batch.map(({ entry }) => entry.first.momentId));
      for (const { entry, head } of batch) {
        const folder = posix.dirname(entry.first.path);
        if (isCreatedSchema(entry)) {
          // Only the schema may be left now. A record History would not
          // restore, or a file someone added since, keeps the Collection.
          const descriptor = posix.basename(entry.first.path);
          const transactional = descriptor === DATASET_DESCRIPTOR_FILENAME;
          if (transactional) {
            const subfolders = new Set<string>();
            for (const { first } of written) {
              if (!first.created || !first.path.startsWith(`${folder}/`)) continue;
              for (
                let dir = posix.dirname(first.path);
                dir.startsWith(`${folder}/`);
                dir = posix.dirname(dir)
              )
                subfolders.add(dir);
            }
            if (subfolders.size) await receipts.flush();
            for (const dir of [...subfolders].sort((a, b) => b.length - a.length)) {
              dependencies.assertCurrent();
              await dependencies.removeEmptyFolder(dir);
            }
          }
          const entries = await dependencies.folderEntries(folder);
          if (
            entries.some((name) => name !== descriptor) ||
            [...review.keys()].some((path) =>
              transactional ? path.startsWith(`${folder}/`) : posix.dirname(path) === folder,
            )
          ) {
            review.set(entry.last.path, { path: entry.last.path, reason: "folder-in-use" });
            continue;
          }
        }
        dependencies.assertCurrent();
        // The engine checks the folder again in its own queue before it
        // removes the schema.
        let result = await dependencies.restore(entry.first.momentId, head, isCreatedSchema(entry));
        if (
          result.kind === "refused" &&
          result.refusal === "live-page-owned" &&
          entry.first.created &&
          dependencies.stopLiveEditing
        ) {
          const retried = await stopLiveEditingThenRestore(entry, result.detail);
          if (retried === null) continue;
          result = retried;
        }
        if (result.kind === "changed" || result.kind === "folder-in-use") {
          const reason = result.kind === "changed" ? "changed-since" : "folder-in-use";
          review.set(entry.last.path, { path: entry.last.path, reason });
          continue;
        }
        if (result.kind === "refused") {
          // History refuses some files, such as a shared live document.
          review.set(
            entry.last.path,
            result.refusal === "shared-live"
              ? {
                  path: entry.last.path,
                  reason: "restore-refused",
                  detail: sharedLiveRestoreDetail(entry.last.path),
                }
              : {
                  path: entry.last.path,
                  reason: "restore-refused",
                  detail: result.detail.slice(0, 500),
                  ...(result.refusal === "synced-deletion" ? { refusal: result.refusal } : {}),
                },
          );
          continue;
        }
        if (result.kind === "rules-unreadable") {
          review.set(entry.last.path, {
            path: entry.last.path,
            reason: "rules-unreadable",
            unreadable: result.unreadable,
          });
          continue;
        }
        const receipt = { ...result.receipt, ...(entry.first.created ? { removed: true } : {}) };
        await receipts.add({
          receipt,
          originalMomentId: entry.first.momentId,
          ...(isCreatedSchema(entry) ? { folder } : {}),
        });
      }
      await receipts.flush();
    }
    await removeRecoveredFolders();
    if (definitions.length > 0) {
      step = "runs";
      runs = await dependencies.undoRuns(definitions);
    }
  } catch (caught) {
    let error = caught;
    try {
      await receipts.flush();
      await removeRecoveredFolders();
    } catch (flushError) {
      error = flushError;
    }
    if (error instanceof UndoRunsStopped) runs = error.runs;
    return done(error instanceof Error ? error.message : String(error));
  }
  return done(null);
}
