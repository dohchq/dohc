import { createHash } from "node:crypto";
import {
  CAPACITY_FULL,
  HELD_CHANGED,
  LiveHostingRefusal,
  ServiceHostRetirementConflict,
  endIdleRetireHold,
} from "./storage/serviceHostEnrollment";
import { DRAIN_TIMEOUT_HEADER, readBoundedJson } from "@dohc/service-http";
import type { ResolveActor } from "@dohc/workspace-auth/session";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import type { LiveNoteAction, LiveNoteRecord } from "@dohc/workspace-contracts/live-note";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import type { LiveJournalHistoryAuthority } from "./storage/liveJournalHistory";
import type {
  LiveNoteStartFailure,
  ServiceHostEnrollment,
  ServiceHostHeldActivation,
  ServiceHostRetirementPreparation,
} from "./storage/serviceHostEnrollment";
import type { startSelfHostedLiveHost } from "./selfHostedLiveHost";
import {
  effectiveShareSelector,
  isLiveEditShareSelector,
  parseStoredAnyShareSelectorJson,
} from "./shareFilter";
import { canonicalLiveSelector } from "./storage/liveDocumentAuthority";
import { workspaceHasLivePause } from "./storage/liveRoomPauses";
import { parseShareId, parseWorkspaceId } from "./requestInputs";
import { badRequest, errorResponse, notFound, RelayError, relayError } from "./errors";
import { conditionalJsonResponse } from "./conditionalJson";
import type { JsonValue } from "@dohc/workspace-engine-client";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import {
  parseLiveUpdateDigest,
  parseLiveUpdateIdentifier,
} from "@dohc/live-session-contract/live-update-admission";
import {
  RecoveryCopyRefusal,
  sameKeptEditsIdentity,
  type ServiceKeptEdits,
} from "./storage/serviceKeptEdits";
import { ServiceActivationDamaged } from "./storage/serviceActivation";
import { LiveRoomUnsavedError, type LiveRooms } from "./liveRoom";
import { liveEditors } from "./liveEditors";
import {
  openLivePage,
  retireIdleLiveNote,
  type AccountFileWriteLiveHost,
} from "./accountFileWrites";

/**
 * Stops a live-hosted note through the real Stop sequence: saves live-room edits first, waits for
 * the running host to prepare retirement (passing `prepared` into `setServiceHostEnrollmentEnabled`),
 * and schedules reconciliation so the host detaches the retired note.
 */
export async function stopAndRetireLiveNote(
  deps: {
    storage: Pick<
      SyncRelayStorage,
      "workspaces" | "readServiceHostEnrollment" | "setServiceHostEnrollmentEnabled"
    >;
    host: Pick<AccountFileWriteLiveHost, "stop" | "reconcile">;
    rooms?: Pick<LiveRooms, "saveFirst">;
  },
  input: {
    workspaceId: string;
    path: string;
    ownerUserId: string;
    retire: boolean;
    objectId?: string;
    restoreFenceGeneration?: number;
    nowMs?: () => number;
    guard: () => void;
    reauthenticate?: () => Promise<void>;
    signal: AbortSignal;
  },
): Promise<ServiceHostEnrollment | "waiting" | null> {
  const { storage, host, rooms } = deps;
  const {
    workspaceId,
    path,
    ownerUserId,
    retire,
    restoreFenceGeneration,
    guard,
    reauthenticate,
    signal,
  } = input;
  const fence = async (prepared?: ServiceHostRetirementPreparation) => {
    if (reauthenticate) await reauthenticate();
    prepared?.assertCurrent();
    return storage.setServiceHostEnrollmentEnabled({
      workspaceId,
      path,
      ownerUserId,
      enabled: false,
      ...(retire
        ? {
            retire: true,
            ...(input.objectId === undefined ? {} : { objectId: input.objectId }),
            ...(restoreFenceGeneration === undefined ? {} : { restoreFenceGeneration }),
            ...(prepared ? { prepared } : {}),
          }
        : {}),
      nowMs: (input.nowMs ?? Date.now)(),
      guard,
    });
  };
  // Stop waits for the host to deliver the document's edits and block new ones.
  const objectId =
    !retire || !storage.workspaces.isOwnedBy(workspaceId, ownerUserId)
      ? undefined
      : (input.objectId ?? storage.readServiceHostEnrollment(workspaceId, path)?.objectId);
  const stop = async (): Promise<ServiceHostEnrollment | "waiting" | null> => {
    const stopped =
      objectId === undefined
        ? await fence()
        : await host.stop({ workspaceId, objectId }, fence, signal);
    return stopped;
  };
  // Stop ends the note's live room, so every edit it took is saved first.
  const activeRooms = objectId === undefined ? undefined : rooms;
  const row = activeRooms
    ? await activeRooms
        .saveFirst({ workspaceId, objectId: objectId! }, stop, signal, {
          whileHosted: true,
        })
        .catch((error: unknown) => {
          if (error instanceof LiveRoomUnsavedError) return "waiting" as const;
          throw error;
        })
    : await stop();
  if (row && row !== "waiting") host.reconcile();
  return row;
}

export function serviceHostSharePaths(
  storage: SyncRelayStorage,
  input: { workspaceId: string; ownerUserId: string; shareId: string; missingOnly?: boolean },
): string[] {
  const share = storage.getShare(input.shareId),
    parsed = share && parseStoredAnyShareSelectorJson(share.selectorJson);
  const selector =
    share &&
    parsed &&
    // Read at most once, when this selector first judges a path in a canvas.
    effectiveShareSelector(() => storage.canvasListFolders(share.workspaceId), parsed, "edit");
  if (
    !share ||
    share.workspaceId !== input.workspaceId ||
    share.granterUserId !== input.ownerUserId ||
    !storage.workspaces.isOwnedBy(input.workspaceId, input.ownerUserId) ||
    !selector ||
    !isLiveEditShareSelector(selector) ||
    !canonicalLiveSelector(share, selector)
  )
    throw notFound();
  const files = storage.readCurrentFileState({
    workspaceId: input.workspaceId,
    versionId: "main",
    selectorPaths: selector.paths,
    limit: 5_000,
    // Only files the share shows count toward the limit.
    visible: (path) => visibleSharePath(selector, path) === path,
  });
  if (files.tooMany) throw badRequest("This share has too many files for live editing.");
  // One layout, or one note that once held a large file, would refuse the whole share.
  const neverLive = (path: string) => {
    const objectId = storage.objectIdAtPathInVersion({
      workspaceId: input.workspaceId,
      versionId: "main",
      path,
    });
    return (
      objectId !== undefined &&
      (storage.wasLayout(input.workspaceId, objectId) ||
        storage.largeFiles.wasLarge(input.workspaceId, objectId))
    );
  };
  const paths: string[] = [];
  for (const file of files.files) {
    if (
      file.contentKind === "text" &&
      liveDocumentKindForPath(file.path) === "richdoc" &&
      visibleSharePath(selector, file.path) === file.path &&
      (!input.missingOnly || !storage.hasKeptServiceHostEnrollment(input.workspaceId, file.path)) &&
      !neverLive(file.path)
    )
      paths.push(file.path);
    // Each page costs a few reads, so a large folder stops at the first one too many.
    if (paths.length > 64) throw badRequest("This server supports up to 64 live documents.");
  }
  return paths;
}

export function discoverServiceHostDocuments(
  storage: SyncRelayStorage,
  onRefused?: (error: RelayError) => void,
  after?: { workspaceId: string; shareId: string },
): { workspaceId: string; shareId: string } | null {
  const existing = new Set(
    storage.listServiceHostEnrollments().map((row) => JSON.stringify([row.workspaceId, row.path])),
  );
  // Homes the server had no room for in this search. The next search asks again.
  const full = new Set<string>();
  // One time for the whole search, so no page turns idle partway and its place goes to a later home.
  const nowMs = Date.now();
  const page = storage.scanServiceHostCandidateShares(after);
  for (const share of page.shares) {
    if (full.has(share.workspaceId)) continue;
    if (liveEditors(storage).isWorkspaceDraining(share.workspaceId)) continue;
    const ownerUserId = share.granterUserId;
    let paths: string[];
    try {
      paths = serviceHostSharePaths(storage, { ...share, ownerUserId, missingOnly: true });
    } catch (error) {
      if (error instanceof RelayError) {
        onRefused?.(error);
        continue;
      }
      throw error;
    }
    for (const path of paths) {
      const key = JSON.stringify([share.workspaceId, path]);
      if (existing.has(key) || storage.hasKeptServiceHostEnrollment(share.workspaceId, path))
        continue;
      try {
        storage.ensureOwnedLiveDocument({
          intent: "share",
          workspaceId: share.workspaceId,
          ownerUserId,
          shareId: share.shareId,
          path,
          nowMs,
          guard: storage.captureStanding(),
        });
      } catch (error) {
        if (error instanceof RelayError) {
          onRefused?.(error);
          // A home over its storage quota has the same code, but a shorter path may still fit.
          if (error.message === CAPACITY_FULL) {
            full.add(share.workspaceId);
            break;
          }
          continue;
        }
        throw error;
      }
      existing.add(key);
    }
  }
  return page.nextCursor;
}

const JOURNAL_QUERY = ["objectId", "lineageClaimId", "restoreFenceGeneration", "after"];
// A journal page's update bytes, past its first row. Rows can each be 20 MiB.
const JOURNAL_PAGE_BYTES = 4 * 1024 * 1024;
export function serviceHostEnrollmentRefusals(
  storage: SyncRelayStorage,
  workspaceId: string,
  ownerUserId: string,
  after?: string,
) {
  const page = storage.scanServiceHostCandidateShares(
    after === undefined ? undefined : { workspaceId, shareId: after },
    workspaceId,
  );
  const refusals: Array<{ shareId: string; paths: string[]; code: string; message: string }> = [];
  // 100 paths × 1024 UTF-16 units × 6 JSON bytes fits; reserve 24 KiB for the envelope and cursor.
  const byteBudget = 1000 * 1024;
  let bytes = 0,
    cursor = after;
  for (const share of page.shares) {
    const previous = cursor;
    cursor = share.shareId;
    if (share.granterUserId !== ownerUserId) continue;
    const parsed = parseStoredAnyShareSelectorJson(share.selectorJson);
    // Picks the share only. `serviceHostSharePaths` judges its paths.
    const selector = parsed && effectiveShareSelector("covered", parsed, "edit");
    if (!selector || !isLiveEditShareSelector(selector) || "kind" in selector) continue;
    try {
      const paths = serviceHostSharePaths(storage, {
        workspaceId,
        ownerUserId,
        shareId: share.shareId,
        missingOnly: true,
      });
      storage.checkServiceHostDocuments({
        workspaceId,
        ownerUserId,
        shareId: share.shareId,
        paths,
      });
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      const refusal = {
        shareId: share.shareId,
        paths: [...selector.paths],
        code: error.code,
        message: error.message,
      };
      const size = Buffer.byteLength(JSON.stringify(refusal)) + 1;
      if (size > byteBudget)
        throw new Error("A live enrollment refusal exceeds its response budget.");
      if (bytes + size > byteBudget) {
        if (previous === undefined) throw new Error("A refusal page cannot advance its cursor.");
        return { refusals, nextCursor: previous };
      }
      bytes += size;
      refusals.push(refusal);
    }
  }
  return { refusals, nextCursor: page.nextCursor?.shareId ?? null };
}

/**
 * A refused queue the server keeps, as its owner sees it. One in the store of
 * an earlier workspace identity is `earlier`, before and after a copy: its
 * owner can save a recovery copy from that store, but nothing delivers it any
 * more, so Try again cannot reach it. `store` tells queues of different stores
 * apart that share an outbox ID, without naming either identity.
 */
function keptView(
  row: ServiceKeptEdits,
  identity: { replicationEpoch: string | null; streamIdentity: string | null } | null,
) {
  const current = sameKeptEditsIdentity(row.identity, identity);
  return {
    objectId: row.objectId,
    path: row.binding.currentPath,
    outboxId: row.outboxId,
    reason: row.reason,
    generation: row.generation,
    store: createHash("sha256")
      .update(JSON.stringify([row.identity.replicationEpoch, row.identity.streamIdentity]))
      .digest("hex")
      .slice(0, 32),
    recovery: current && row.retrying ? "retrying" : row.copied ? "copied" : "paused",
    ...(current ? {} : { earlier: true }),
  };
}

/** A kept edits action that names a refusal the server no longer has, or a Try again of an earlier store's. Answered as 409 with its code. */
class KeptEditsConflict extends Error {
  constructor(readonly code: "kept-edits-changed" | "kept-edits-earlier") {
    super(
      code === "kept-edits-changed"
        ? "This document changed. Check where it stands now, then try again."
        : "The server kept these edits in an earlier copy of this workspace. Save a recovery copy to get them back.",
    );
  }
}
const isPageCursor = (value: unknown) =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join() === "offset,part,sequence,snapshot" &&
  typeof (value as Record<string, unknown>).snapshot === "string" &&
  typeof (value as Record<string, unknown>).part === "string" &&
  Number.isSafeInteger((value as Record<string, unknown>).sequence) &&
  Number.isSafeInteger((value as Record<string, unknown>).offset);

const isCheckpointDigest = (value: unknown) =>
  value === null || (typeof value === "string" && /^[0-9a-f]{64}$/.test(value));

/**
 * The owner's actions on a refused queue the server keeps. `page` returns one
 * bounded engine page of it for a recovery copy, after the previous page's
 * `cursor`, from whatever store holds it; `retry` is Try again, for a queue
 * of the current store only; and `copied` records that a durable recovery
 * copy of this refusal exists, with the `checkpointDigest` its header named,
 * after which the server may let the document, or the earlier store, go once
 * that is still what a copy reads. Each names the refusal it saw.
 */
async function keptEditsAction(
  storage: SyncRelayStorage,
  host: KeptEditsHost,
  workspaceId: string,
  input: Record<string, unknown>,
  guard: () => void,
  signal: AbortSignal,
) {
  const keys = Object.keys(input).sort().join();
  const shaped =
    input.action === "page"
      ? keys === "action,generation,outboxId" ||
        (keys === "action,cursor,generation,outboxId" && isPageCursor(input.cursor))
      : input.action === "copied"
        ? keys === "action,checkpointDigest,generation,outboxId" &&
          isCheckpointDigest(input.checkpointDigest)
        : input.action === "retry" && keys === "action,generation,outboxId";
  if (!shaped || typeof input.outboxId !== "string" || !Number.isSafeInteger(input.generation))
    throw badRequest("A kept edits action, queue and refusal are required.");
  // A generation names one row, whatever store holds its queue.
  const refusal = { workspaceId, outboxId: input.outboxId, generation: Number(input.generation) },
    kept = storage.readServiceKeptEditsRefusal(refusal);
  if (!kept) throw new KeptEditsConflict("kept-edits-changed");
  if (input.action === "page") {
    const page = await host.keptEdits.page(kept, input.cursor as JsonValue | undefined, signal);
    if (!storage.readServiceKeptEditsRefusal(refusal))
      throw new KeptEditsConflict("kept-edits-changed");
    return { ok: true, page };
  }
  if (input.action === "copied") {
    if (
      !storage.confirmServiceKeptEditsCopy({
        workspaceId,
        outboxId: kept.outboxId,
        generation: kept.generation,
        checkpointDigest: input.checkpointDigest as string | null,
      })
    )
      throw new KeptEditsConflict("kept-edits-changed");
    host.reconcile();
    // A handle that does not close now closes once idle.
    await host.keptEdits.copied(kept).catch(() => {});
    return { ok: true };
  }
  if (!sameKeptEditsIdentity(kept.identity, storage.getWorkspaceIdentity(workspaceId)))
    throw new KeptEditsConflict("kept-edits-earlier");
  if (kept.retrying) throw new KeptEditsConflict("kept-edits-changed");
  const outcome = await host.keptEdits.retry(kept, guard, signal);
  if (outcome === "unavailable")
    throw relayError(
      "conflict",
      "Live editing is off for this document. Save a recovery copy to get your edits back.",
    );
  if (outcome === "changed") throw new KeptEditsConflict("kept-edits-changed");
  return { ok: true };
}

/**
 * The paths the enrollment routes answer: the workspace's live host, the owner's actions on edits
 * the server kept, and a retired note's journal.
 */
export const isServiceHostEnrollmentPath = (pathname: string) =>
  /^\/sync\/[^/]+\/live-host(?:\/kept-edits|\/journal)?$/.test(pathname);

type KeptEditsHost = Pick<
  Awaited<ReturnType<typeof startSelfHostedLiveHost>>,
  "keptEdits" | "reconcile"
>;

/** Recovery page reads the relay runs at once. The rest wait their turn, holding no queue bytes. */
export const MAX_KEPT_EDITS_READS = 2;
// Resolves to a release once a read may run. Releasing again changes nothing.
function readTurns(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (signal: AbortSignal): Promise<() => void> => {
    while (active >= max) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal.removeEventListener("abort", stop);
          resolve();
        };
        const stop = () => {
          const index = waiting.indexOf(wake);
          if (index >= 0) waiting.splice(index, 1);
          reject(signal.reason);
        };
        waiting.push(wake);
        signal.addEventListener("abort", stop, { once: true });
      });
    }
    active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      waiting.shift()?.();
    };
  };
}
function heldResponse(body: unknown, release: () => void, signal: AbortSignal): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  let sent = false;
  signal.addEventListener("abort", release, { once: true });
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(bytes);
            return;
          }
          controller.close();
          release();
        },
        cancel() {
          release();
        },
      },
      { highWaterMark: 0 },
    ),
    {
      headers: {
        "content-type": "application/json",
        "cache-control": "private, no-store",
        [DRAIN_TIMEOUT_HEADER]: "1",
      },
    },
  );
}

/** What readiness reads of the self-hosted live host. */
export type ServiceHostReadinessHost = Pick<
  Awaited<ReturnType<typeof startSelfHostedLiveHost>>,
  "ready" | "unavailable" | "blocked" | "holdReason" | "failing" | "diverged" | "historyHeld"
>;
/**
 * One enrolled document's readiness, as its owner's list and an agent's open answer it. `failure` is on a
 * `live-start-failing` row: the server's word for why, and when its failures began.
 */
export type ServiceHostDocumentState =
  | {
      path: string;
      objectId: string;
      status: "paused" | "preparing" | "unavailable";
      reason?: string;
      failure?: { word: string; since: string };
    }
  | {
      path: string;
      objectId: string;
      status: "ready";
      document: { binding: LiveObjectBinding; relayDatabaseNamespace: string };
      historyHeld?: { since: string; limitBytes: number };
    };
/**
 * Each enrolled document's readiness, from its row, the host, and the metadata
 * of its current activation and live document. It reads no state bytes, and reads
 * each baseline's bytes once per process to learn its note format.
 */
const START_FAILED: Readonly<Record<LiveNoteStartFailure, string>> = {
  refused: "session-host-refused",
  "no-lineage": "live-document-without-lineage",
  failing: "session-host-refused",
};
const RESUMABLE = new Set([
  "session-host-refused",
  "live-document-without-lineage",
  "live-seed-fidelity-refused",
  "live-edit-unadmitted",
  "live-history-over-budget",
  "live-start-failing",
]);
export function serviceHostReadiness(options: {
  storage: SyncRelayStorage;
  history: LiveJournalHistoryAuthority;
  host: ServiceHostReadinessHost;
  activation: Pick<ReturnType<SyncRelayStorage["createServiceActivationStore"]>, "readiness">;
}) {
  const { storage, history, host, activation } = options;
  const changed = (row: ServiceHostEnrollment) =>
    !storage.workspaces.isOwnedBy(row.workspaceId, row.ownerUserId) ||
    storage.verifyWorkspaceIdentity(row) !== "matched";
  // Nothing its owner does, not even a Pause or Stop, continues a document
  // whose hosted replica diverged. Its store stays for the operator.
  const diverged = (row: ServiceHostEnrollment) => !changed(row) && host.diverged(row);
  // Each row names its document, so its owner's Stop and Resume act on that document alone.
  function state(row: ServiceHostEnrollment): ServiceHostDocumentState {
    const base = { path: row.path, objectId: row.objectId };
    // Not live yet. A host that is down says only that, and a held document reads as Preparing. A document whose
    // activation keeps failing says why, while its start clock runs.
    const starting = (): ServiceHostDocumentState => {
      if (host.unavailable) return { ...base, status: "unavailable" };
      const failing = host.holdReason(row) === undefined ? host.failing(row) : undefined;
      return failing
        ? {
            ...base,
            status: "unavailable",
            reason: "live-start-failing",
            failure: { word: failing.word, since: new Date(failing.since).toISOString() },
          }
        : { ...base, status: "preparing" };
    };
    if (diverged(row)) return { ...base, status: "unavailable", reason: "session-host-diverged" };
    // A Pause still waiting for its document to unload reads as paused.
    if (row.note.state === "off")
      return row.note.reason === "start-failed"
        ? { ...base, status: "unavailable", reason: START_FAILED[row.note.cause!] }
        : { ...base, status: "paused" };
    if (changed(row)) return { ...base, status: "unavailable", reason: "workspace-changed" };
    if (
      storage.objectIdAtPathInVersion({
        workspaceId: row.workspaceId,
        versionId: "main",
        path: row.path,
      }) !== row.objectId
    )
      return { ...base, status: "unavailable", reason: "document-unavailable" };
    // Only the owner's Resume lets the host try a document it could not continue, except one whose history is past the
    // read budget, which also tries again after its wait.
    // One with no live-editing history needs its owner to open it first. A Resume of one whose
    // host copy is missing an owner edit retires its held activation.
    const block = host.blocked(row);
    if (block)
      return {
        ...base,
        status: "unavailable",
        reason:
          block === "without-lineage"
            ? "live-document-without-lineage"
            : block === "seed-fidelity"
              ? "live-seed-fidelity-refused"
              : block === "live-edit-unadmitted"
                ? "live-edit-unadmitted"
                : block === "history-over-budget"
                  ? "live-history-over-budget"
                  : "session-host-refused",
      };
    if (host.holdReason(row) === "hosted-conflict-parent-withheld")
      return { ...base, status: "unavailable", reason: "conflict-parent-withheld" };
    // A damaged activation record stops its own document, not the list. Only the operator can repair it.
    let saved: ReturnType<typeof activation.readiness>;
    try {
      saved = activation.readiness(row.workspaceId, row.path, row.objectId);
    } catch (error) {
      if (!(error instanceof ServiceActivationDamaged)) throw error;
      return { ...base, status: "unavailable", reason: "session-host-diverged" };
    }
    if (saved && storage.liveNoteFormatOld(saved.binding))
      return { ...base, status: "unavailable", reason: "note-format-old" };
    if (row.note.state !== "live" || !saved?.completed) return starting();
    const document = {
      workspaceId: row.workspaceId,
      mainVersionId: "main",
      objectId: saved.objectId,
      lineageClaimId: saved.lineageClaimId,
    };
    const current = storage.resolveCurrentLiveDocumentBindingFromMetadata({
      document,
      actor: { kind: "owner", userId: row.ownerUserId },
    });
    if (current.kind !== "current" || !host.ready(document)) return starting();
    const held = host.historyHeld(row);
    return {
      ...base,
      path: current.binding.currentPath,
      status: "ready",
      document: { binding: current.binding, relayDatabaseNamespace: history.namespace },
      ...(held && {
        historyHeld: {
          since: new Date(held.since).toISOString(),
          limitBytes: held.limitBytes,
        },
      }),
    };
  }
  return { changed, diverged, state };
}

export function createServiceHostEnrollmentRoutes(options: {
  storage: SyncRelayStorage;
  history: LiveJournalHistoryAuthority;
  resolveActor: ResolveActor;
  host: ServiceHostReadinessHost &
    Pick<
      Awaited<ReturnType<typeof startSelfHostedLiveHost>>,
      "reconcile" | "unblock" | "keptEdits" | "stop"
    >;
  rooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
}) {
  const { storage, history, host } = options;
  const activation = storage.createServiceActivationStore(history),
    reads = readTurns(MAX_KEPT_EDITS_READS);
  const { changed, diverged, state } = serviceHostReadiness({ storage, history, host, activation });
  // The exact prepared activation, pending or completed, of a document the host
  // holds for an unadmitted live edit. Its Resume retires that activation inside
  // the enrollment transaction, which checks the hold again there.
  function heldActivation(row: ServiceHostEnrollment): ServiceHostHeldActivation | undefined {
    if (host.blocked(row) !== "live-edit-unadmitted") return undefined;
    const saved = activation.readiness(row.workspaceId, row.path, row.objectId),
      identity = storage.getWorkspaceIdentity(row.workspaceId);
    if (!saved || !identity) return undefined;
    return {
      activationId: saved.activationId,
      replicationEpoch: identity.replicationEpoch,
      streamIdentity: identity.streamIdentity,
      assertHeld() {
        if (host.blocked(row) !== "live-edit-unadmitted")
          throw relayError("conflict", HELD_CHANGED);
      },
    };
  }
  function answered<Document extends { path: string; reason?: string | undefined }>(
    row: ServiceHostEnrollment,
    document: Document,
  ) {
    const { sinceMs, ...stored } = row.note;
    const at = storage.objectMoment({
      workspaceId: row.workspaceId,
      objectId: row.objectId,
      versionId: "main",
    })?.path;
    const moved = at !== row.path;
    const record: LiveNoteRecord = { ...stored, since: new Date(sinceMs).toISOString() };
    const actions: LiveNoteAction[] = [];
    if (!row.retired && !diverged(row)) actions.push("stop");
    if (
      !changed(row) &&
      !diverged(row) &&
      (moved
        ? Boolean(at && storage.canResumeMovedServiceHostEnrollment(row, at))
        : row.note.state === "off"
          ? !storage.hasServiceHostConflictEffect(row)
          : RESUMABLE.has(document.reason ?? ""))
    )
      actions.push("resume");
    return { ...document, record, actions, ...(moved && at ? { movedTo: at } : {}) };
  }
  const response = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
  const conditional = (request: Request, body: unknown) =>
    conditionalJsonResponse(request, body, { "cache-control": "private, no-store" });
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url),
        parts = url.pathname.split("/");
      const retiredPage =
        request.method === "GET" &&
        url.searchParams.get("retired") === "1" &&
        [...url.searchParams.keys()].every((key) => key === "retired" || key === "after") &&
        url.searchParams.getAll("retired").length === 1 &&
        url.searchParams.getAll("after").length <= 1;
      const refusalPage =
        request.method === "GET" &&
        url.searchParams.get("refusals") === "1" &&
        [...url.searchParams.keys()].every((key) => key === "refusals" || key === "after") &&
        url.searchParams.getAll("refusals").length === 1 &&
        url.searchParams.getAll("after").length <= 1;
      const keptPage =
        request.method === "GET" &&
        url.searchParams.get("kept") === "1" &&
        [...url.searchParams.keys()].every((key) => key === "kept" || key === "after") &&
        url.searchParams.getAll("kept").length === 1 &&
        url.searchParams.getAll("after").length === 1;
      if ([retiredPage, refusalPage, keptPage].filter(Boolean).length > 1) throw notFound();
      const keptPath =
        parts.length === 5 && parts[4] === "kept-edits" && request.method === "POST" && !url.search;
      const journalPath =
        parts.length === 5 &&
        parts[4] === "journal" &&
        request.method === "GET" &&
        [...url.searchParams.keys()].length === 4 &&
        JOURNAL_QUERY.every((key) => url.searchParams.getAll(key).length === 1);
      if (
        (parts.length !== 4 && !keptPath && !journalPath) ||
        parts[1] !== "sync" ||
        parts[3] !== "live-host" ||
        (url.search && !retiredPage && !refusalPage && !keptPage && !journalPath) ||
        request.headers.has("cookie") ||
        !/^Bearer [^\s]+$/.test(request.headers.get("authorization") ?? "") ||
        !["GET", "POST", "DELETE"].includes(request.method)
      )
        throw notFound();
      const workspaceId = parseWorkspaceId(decodeURIComponent(parts[2]!));
      const actor = await options.resolveActor(request, workspaceId);
      // Only the workspace's owner, never a recipient of its shares.
      const guard = () => {
        request.signal.throwIfAborted();
        if (
          actor.workspaceId !== workspaceId ||
          !storage.workspaces.isOwnedBy(workspaceId, actor.userId) ||
          storage.workspaces.intake(workspaceId)
        )
          throw notFound();
      };
      guard();
      if (refusalPage)
        return conditional(request, {
          ok: true,
          ...serviceHostEnrollmentRefusals(
            storage,
            workspaceId,
            actor.userId,
            url.searchParams.has("after")
              ? parseShareId(url.searchParams.get("after") ?? undefined)
              : undefined,
          ),
        });
      // A retired note's journal through its retirement's F, for the owner's desktop to catch up on
      // what it saved there before it lets go of the note.
      if (journalPath) {
        const count = (key: string) => {
          const value = url.searchParams.get(key)!;
          if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))
            throw badRequest("Invalid journal page.");
          return Number(value);
        };
        const text = (parse: () => string) => {
          try {
            return parse();
          } catch {
            throw badRequest("Invalid journal page.");
          }
        };
        const page = storage.readRetiredJournalPage({
          workspaceId,
          objectId: text(() => parseLiveUpdateIdentifier(url.searchParams.get("objectId"))),
          lineageClaimId: text(() => parseLiveUpdateDigest(url.searchParams.get("lineageClaimId"))),
          restoreFenceGeneration: count("restoreFenceGeneration"),
          after: count("after"),
          budgetBytes: JOURNAL_PAGE_BYTES,
        });
        if (!page) return response({ ok: false, code: "retirement-not-found" }, 409);
        return response({
          ok: true,
          acceptedCursor: page.acceptedCursor,
          rows: page.rows.map((row) => ({
            journalCursor: row.journalCursor,
            ...(row.rowsThrough === undefined ? {} : { rowsThrough: row.rowsThrough }),
            update: Buffer.from(row.updateBytes).toString("base64"),
          })),
          nextAfter: page.nextAfter,
        });
      }
      if (retiredPage) {
        const page = storage.listRetiredServiceHostEnrollments(
          workspaceId,
          url.searchParams.get("after") ?? undefined,
        );
        // `stopped`: the owner's Pause or Stop retired it, so only their Resume hosts it again. Any open re-enrolls one retired without one.
        return response({
          ok: true,
          documents: page.documents.map((row) => {
            const at = storage.objectMoment({
              workspaceId: row.workspaceId,
              objectId: row.objectId,
              versionId: "main",
            })?.path;
            const conflictEffect =
              storage.hasServiceHostConflictEffect(row) ||
              (typeof at === "string" &&
                at !== row.path &&
                storage.hasServiceHostConflictEffect({ ...row, path: at }));
            const reason = diverged(row)
              ? "session-host-diverged"
              : row.note.reason === "start-failed"
                ? START_FAILED[row.note.cause!]
                : !changed(row) && conflictEffect
                  ? "conflict-parent-withheld"
                  : undefined;
            return answered(row, {
              path: row.path,
              objectId: row.objectId,
              status: "retired",
              stopped: row.ownerStop !== null,
              // F once the retirement finished, the journal cursor the owner's desktop lets go at.
              ...((cursor) => (cursor === null ? {} : { acceptedCursor: cursor }))(
                storage.retiredAcceptedCursor(workspaceId, row.objectId),
              ),
              ...(reason ? { reason } : {}),
            });
          }),
          nextCursor: page.nextCursor,
        });
      }
      // Later pages of the edits the server kept, after the first page's `keptEditsCursor`.
      if (keptPage) {
        const after = Number(url.searchParams.get("after"));
        if (!/^[1-9][0-9]*$/.test(url.searchParams.get("after")!) || !Number.isSafeInteger(after))
          throw badRequest("A kept edits cursor is required.");
        const page = storage.listServiceKeptEdits(workspaceId, after),
          identity = storage.getWorkspaceIdentity(workspaceId);
        return response({
          ok: true,
          keptEdits: page.keptEdits.map((row) => keptView(row, identity)),
          nextCursor: page.nextCursor,
        });
      }
      // Whether the workspace's hosted replica diverged, even once its owner stopped every document.
      if (request.method === "GET") {
        const identity = storage.getWorkspaceIdentity(workspaceId),
          kept = storage.listServiceKeptEdits(workspaceId),
          candidates = storage.scanServiceHostCandidateShares(undefined, workspaceId);
        return conditional(request, {
          ok: true,
          diverged: !!identity && host.diverged({ workspaceId, ...identity }),
          // `head`: the note's last accepted journal position, so the owner's desktop can skip a
          // note it has already applied. A position, never content; only the owner reads this list.
          documents: storage.listServiceHostEnrollments(workspaceId).map((row) => {
            const document = state(row);
            return answered(
              row,
              document.status === "ready"
                ? {
                    ...document,
                    head: storage.automationRecordJournalCursor(document.document.binding),
                  }
                : document,
            );
          }),
          ...(kept.keptEdits.length
            ? { keptEdits: kept.keptEdits.map((row) => keptView(row, identity)) }
            : {}),
          ...(kept.nextCursor === null ? {} : { keptEditsCursor: kept.nextCursor }),
          // Always sent, so the owner's desktop asks for its pauses and refusals only when there
          // can be some. `hasPauses` is read after the documents: a note that pauses in between counts.
          hasPauses: workspaceHasLivePause(storage as StorageContext, workspaceId),
          hasEditShares: candidates.shares.length > 0 || candidates.nextCursor !== null,
        });
      }
      if (
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
      )
        throw badRequest("Expected a JSON request.");
      const raw = await readBoundedJson(request, 16 * 1024, request.signal);
      guard();
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw badRequest("Invalid live host request.");
      const input = raw as Record<string, unknown>;
      if (keptPath) {
        if (input.action !== "page") {
          const result = await keptEditsAction(
            storage,
            host,
            workspaceId,
            input,
            guard,
            request.signal,
          );
          guard();
          return response(result);
        }
        const release = await reads(request.signal);
        try {
          const result = await keptEditsAction(
            storage,
            host,
            workspaceId,
            input,
            guard,
            request.signal,
          );
          guard();
          return heldResponse(result, release, request.signal);
        } catch (error) {
          release();
          throw error;
        }
      }
      if (request.method === "DELETE" && input.idle !== undefined) {
        if (
          Object.keys(input).some((key) => key !== "objectId" && key !== "idle") ||
          typeof input.idle !== "boolean" ||
          typeof input.objectId !== "string" ||
          input.objectId === ""
        )
          throw badRequest("An object ID is required to retire an idle note.");
        if (!input.idle) {
          endIdleRetireHold(storage, workspaceId, input.objectId, true);
          return response({ ok: true });
        }
        const status = await retireIdleLiveNote(
          { storage, liveHost: () => host, liveRooms: () => options.rooms?.() },
          {
            workspaceId,
            objectId: input.objectId,
            ownerUserId: actor.userId,
            nowMs: Date.now,
            signal: request.signal,
          },
        );
        return response({ ok: true, status });
      }
      if (request.method === "DELETE") {
        if (
          Object.keys(input).some(
            (key) => !["path", "objectId", "retire", "restoreFenceGeneration"].includes(key),
          ) ||
          typeof input.path !== "string" ||
          (input.objectId !== undefined &&
            (typeof input.objectId !== "string" || input.retire !== true)) ||
          (input.retire !== undefined && input.retire !== true) ||
          (input.restoreFenceGeneration !== undefined &&
            (!Number.isSafeInteger(input.restoreFenceGeneration) ||
              Number(input.restoreFenceGeneration) < 0 ||
              input.retire !== true))
        )
          throw badRequest("A document path and optional retirement are required.");
        const row = await stopAndRetireLiveNote(
          { storage, host, rooms: options.rooms?.() },
          {
            workspaceId,
            path: input.path as string,
            ownerUserId: actor.userId,
            retire: input.retire === true,
            ...(input.objectId === undefined ? {} : { objectId: input.objectId as string }),
            ...(input.restoreFenceGeneration === undefined
              ? {}
              : { restoreFenceGeneration: Number(input.restoreFenceGeneration) }),
            guard,
            signal: request.signal,
          },
        );
        if (row === "waiting") throw relayError("edits-pending");
        if (!row) throw notFound();
        // `changed` says whether this request retired the document, as its transaction found the row.
        return response({
          ok: true,
          ...answered(
            row,
            input.retire === true
              ? {
                  path: row.path,
                  objectId: row.objectId,
                  status: "retired",
                  acceptedCursor: row.acceptedCursor,
                  changed: row.changed === true,
                }
              : state(row),
          ),
        });
      }
      // `{shareId}` enrolls the share's documents, and with `retry` only those that have no row. `{path}` is the owner's
      // Resume, and `{path, open: true}` the owner's desktop opening a document, which may enroll it for the first time.
      if (
        Object.keys(input).some((key) => !["path", "shareId", "retry", "open"].includes(key)) ||
        (input.shareId !== undefined && typeof input.shareId !== "string") ||
        (input.path !== undefined && typeof input.path !== "string") ||
        (input.retry !== undefined && typeof input.retry !== "boolean") ||
        (input.open !== undefined && input.open !== true) ||
        (input.path === undefined) === (input.shareId === undefined) ||
        (input.retry !== undefined && input.shareId === undefined) ||
        (input.open !== undefined && input.path === undefined)
      )
        throw badRequest("An owned share or retained document is required.");
      if (input.path === undefined) {
        const shareId = parseShareId(input.shareId as string);
        const paths = serviceHostSharePaths(storage, {
          workspaceId,
          shareId,
          ownerUserId: actor.userId,
          missingOnly: input.retry === true,
        });
        const rows = storage.ensureOwnedLiveDocuments(
          paths.map((path) => ({
            intent: "share" as const,
            workspaceId,
            path,
            shareId,
            ownerUserId: actor.userId,
            nowMs: Date.now(),
            guard,
          })),
        );
        host.reconcile();
        const documents = rows.map((row) => answered(row, state(row)));
        return response(
          { ok: true, documents },
          documents.every((row) => row.status === "ready") ? 200 : 202,
        );
      }
      const path = input.path as string,
        retained = storage.readServiceHostEnrollment(workspaceId, path);
      const note = () => {
        const objectId = storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path });
        return (
          storage.readServiceHostEnrollment(workspaceId, path) ??
          (objectId === undefined
            ? null
            : storage.readServiceHostEnrollmentByObjectId(workspaceId, objectId))
        );
      };
      let enabled = false;
      const common = {
        workspaceId,
        path,
        ownerUserId: actor.userId,
        nowMs: Date.now(),
        guard,
        changed: (value: boolean) => {
          enabled = value;
        },
      };
      let row: ServiceHostEnrollment;
      if (input.open === true) {
        // A refusal is an answer, not an error: the desktop stops asking until its owner opens the document again or Resumes.
        try {
          const opened = openLivePage(storage, {
            ...common,
            intent: "owner-open",
            diverged,
          });
          if (!opened) {
            host.reconcile();
            // The desktop asks again after this. "preparing" would tell it the page is hosted.
            throw relayError("server_busy");
          }
          row = opened;
        } catch (error) {
          if (!(error instanceof LiveHostingRefusal)) throw error;
          const found = note();
          const refusal = {
            path: found?.path ?? path,
            ...(found ? { objectId: found.objectId } : {}),
            changed: false,
            ...(error.reason === "paused"
              ? { status: "paused" }
              : { status: "unavailable", reason: error.reason }),
          };
          return response({ ok: true, ...(found ? answered(found, refusal) : refusal) }, 202);
        }
      } else {
        const held = retained?.ownerUserId === actor.userId ? heldActivation(retained) : undefined;
        try {
          row = storage.ensureOwnedLiveDocument({
            ...common,
            intent: "owner-resume",
            ...(held ? { held } : {}),
          });
        } catch (error) {
          const found = error instanceof RelayError && error.code === "conflict" ? note() : null;
          const moved = found
            ? answered(found, { path: found.path, objectId: found.objectId })
            : undefined;
          if (!moved?.movedTo) throw error;
          return response(
            { ok: false, code: "conflict", error: (error as Error).message, ...moved },
            409,
          );
        }
      }
      // A Resume gives a blocked document one more attempt in the store it has. It changed live editing
      // when it enabled the document or ended that block; a document already hosted is unchanged. An open unblocks nothing.
      const unblocked = input.open !== true && host.unblock(row);
      host.reconcile();
      const document = state(row);
      return response(
        { ok: true, ...answered(row, document), changed: enabled || unblocked },
        document.status === "ready" ? 200 : 202,
      );
    } catch (error) {
      if (error instanceof KeptEditsConflict)
        return response({ ok: false, code: error.code, error: error.message }, 409);
      if (error instanceof RecoveryCopyRefusal)
        return response(
          {
            ok: false,
            code: "kept-edits-unrecoverable",
            reason: error.reason,
            error: error.message,
          },
          409,
        );
      if (error instanceof ServiceHostRetirementConflict)
        return response(
          {
            ok: false,
            code: "restore-fenced",
            restoreFenceGeneration: error.restoreFenceGeneration,
          },
          409,
        );
      return errorResponse(error);
    }
  };
}
