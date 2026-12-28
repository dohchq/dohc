import { catchUpFromJournal, OwnerJournalPending, type OwnerJournalRead } from "./ownerJournal";
import {
  reconcileOwnerLiveStops,
  releaseRetiredOwnerNotes,
  type OwnerLiveStop,
  type OwnerStopRetirementTarget,
} from "./ownerLiveStop";
import {
  holdsRoom,
  settleOwnerLivePauses,
  type OwnerLivePause,
  type RelayLivePause,
} from "./ownerLivePause";
import {
  EngineRequestError,
  type EngineDaemonLifecycleOptions,
  type EngineWorkspace,
} from "@dohc/workspace-engine-client/daemon";
import type { WorkspaceActivityScope } from "../ipc/workspaceActivityBroadcast";
import type { RegistryEntry } from "./registryStore";
import type { WorkspaceAuthorityOperation } from "./workspaceAuthorityOwner";
import type { DesktopOwnerDeliveryConfig, startDesktopOwnerDelivery } from "./desktopOwnerDelivery";
import type { OwnerLiveEngine, OwnerOutbox } from "./ownerLiveEngine";
import { relayUrlsMatch } from "./syncCode";
import {
  catchUpOwnerDocuments,
  listedOwnerDeliveryPaths,
  readyOwnerDeliveryDocuments,
  startServerOwnerDelivery,
  type ListedOwnerDeliveryDocument,
} from "./serverOwnerDelivery";
import { OwnerLiveDiscoveryError } from "./serverOwnerConnection";
import type { LiveDocumentPath } from "./moveAcceptedEditsGuard";
import {
  readServerKeptEdits,
  readServerKeptEditsQueue,
  sameGeneration,
  ServerKeptEditsConflict,
  type OwnerLiveHeadCache,
  type OwnerLiveQuarantineRecord,
  type ServerKeptEdits,
} from "./ownerLiveQuarantine";
import type { JsonValue } from "@dohc/workspace-engine-client";
import {
  keptEarlierError,
  keptEarlierRelease,
  recoverySnapshot,
  sameBinding,
  sameRelease,
  type UnwrittenRelease,
  type UnwrittenReleases,
} from "./ownerLiveReleases";
import type { LiveRecoveryFiles, LiveRecoveryPackage } from "./ownerLiveRecoveryCopy";
import type { DocumentProjection } from "./documentProjection";
import { createDurableFile } from "./workspaceFiles";
import type { OwnerLiveQuarantine } from "../ipc/bridgeContract";
import type { OwnerLiveDocumentActionDependencies } from "../ipc/relaySharesIpc";
import type { LiveObjectBinding } from "@dohc/workspace-engine-client";

export interface ServerOwnerDelivery {
  prepare(): Promise<Omit<DesktopOwnerDeliveryConfig, "relayUrl" | "documents">>;
  workspaceIds(): string[];
  hasRefusals(workspaceId: string): boolean | undefined;
  connect(
    workspace: RegistryEntry,
    signal: AbortSignal,
  ): Promise<{
    bearer: string;
    accountId: string;
    relayUrl: string;
    signal: AbortSignal;
    assertCurrent(): void;
    /** Reads one page of the shares the server can't host, at most every ten seconds. */
    refusals(attempt: AbortSignal): Promise<void>;
    /** No share lets anyone edit, so none is refused, and any refusal told before has ended. */
    noRefusals(): void;
    /** The server's list of the workspace's hosted documents. `fresh` skips one read before this call. */
    documents(signal: AbortSignal, fresh?: boolean): Promise<unknown>;
    retire(binding: OwnerStopRetirementTarget, signal: AbortSignal): Promise<number | null>;
    /** A page of a retired note's saves after `after`, for its owner's release. */
    journal(
      binding: LiveObjectBinding,
      after: number,
      signal: AbortSignal,
    ): ReturnType<OwnerJournalRead>;
    /**
     * The owner's page read, Try again or confirmed copy of edits the server
     * keeps, by the refusal the owner saw. A page read continues after the
     * previous page's `cursor`, and a confirmed copy names the checkpoint it
     * read. Throws ServerKeptEditsConflict when the server answers that the
     * refusal changed, or that it cannot reach its edits now.
     */
    keptEdits(
      input:
        | { action: "page"; outboxId: string; generation: number; cursor?: JsonValue }
        | { action: "retry"; outboxId: string; generation: number }
        | {
            action: "copied";
            outboxId: string;
            generation: number;
            checkpointDigest: string | null;
          },
      signal: AbortSignal,
    ): Promise<unknown>;
    /** A later page of the edits the server keeps, after the cursor the previous page named. */
    keptEditsPage(after: number, signal: AbortSignal): Promise<unknown>;
    /**
     * The owner's open of a document this computer holds an owner binding for
     * and the server does not list as ready. `refused` when only the owner can
     * change the server's answer.
     */
    open(path: string, signal: AbortSignal): Promise<"hosted" | "refused">;
    /** The notes the server paused for good, oldest first. */
    livePauses(signal: AbortSignal): Promise<RelayLivePause[]>;
    /** A pause's copy of its room, read to the length its list gave. */
    livePauseCopy(pauseId: string, byteLength: number, signal: AbortSignal): Promise<Uint8Array>;
    /** The copy is written next to the note, so the server deletes its own. */
    livePauseCopyWritten(pauseId: string, sha256: string, signal: AbortSignal): Promise<void>;
    resumeLivePause(pauseId: string, signal: AbortSignal): Promise<void>;
  } | null>;
}
type ServerOwnerSession = NonNullable<Awaited<ReturnType<ServerOwnerDelivery["connect"]>>>;
/** How often each live note opens its connection even when the server's list says nothing changed. */
export const OWNER_FULL_PASS_MS = 5 * 60_000;

type OwnerLiveDeliveryStatus = "preparing" | "active" | "retrying";
type OwnerLiveDeliveryReason =
  | "document-unavailable"
  | "workspace-changed"
  | "session-host-refused"
  | "session-host-diverged"
  | "live-document-without-lineage"
  | "live-seed-fidelity-refused"
  | "live-edit-unadmitted"
  | "conflict-parent-withheld"
  | "live-history-over-budget"
  | "live-start-failing"
  | "live-history-held"
  | "note-format-old"
  | "restart-required"
  | "unsent-edits-limit"
  | OwnerLiveDiscoveryError["reason"];

/** What the engine lifecycle needs from owner live delivery. */
export interface OwnerLiveLifecycle {
  /** Reads the private owner config, or prepares the server's. Returns the daemon's ingress for it. */
  prepare(
    env: NodeJS.ProcessEnv,
    ownerHostConfigured: boolean,
  ): Promise<NonNullable<EngineDaemonLifecycleOptions["privateOwnerHost"]> | undefined>;
  /** Starts delivery once the previous stop settled. A later start or stop wins. */
  start(): void;
  /** Ends every pass, room and loop. Resolves once each has released its workspace session. */
  stop(): Promise<void>;
  /** Whether a close of this workspace must stop delivery first. */
  usesWorkspace(workspaceId: string): boolean;
  /** A workspace opened: read its waiting notes and refused edits again (not for a received share). */
  workspaceOpened(workspace: EngineWorkspace): void;
}

interface OwnerLiveDeliveryDependencies {
  engine: OwnerLiveEngine;
  serverOwnerDelivery?: ServerOwnerDelivery;
  /** Stops that took refused edits out of their queue but did not write the file. */
  ownerLiveReleases: UnwrittenReleases;
  localPersonId(): string;
  /** Builds a recovery copy's Markdown off main. */
  documentProjection: DocumentProjection;
  ownerDeliveryCredentials?(): {
    bearer: string;
    accountId: string;
    relayUrl: string;
    signal: AbortSignal;
  } | null;
  findWorkspace(workspaceId: string): RegistryEntry | null;
  isQuitting(): boolean;
  workspaceAuthorities: {
    withOperation?<Result>(
      workspaceId: string,
      work: (
        operation: WorkspaceAuthorityOperation<RegistryEntry, unknown>,
      ) => Result | Promise<Result>,
    ): Promise<Result>;
  };
  notifyRenderer(scope?: WorkspaceActivityScope): void;
  notifyOwnerDeliveryChanged?(workspaceId: string): void;
  // The notes waiting for the server may differ from the last read: the server accepted or
  // refused a document's edits, or a workspace this computer owns opened.
  notifyOwnerDraftsChanged?(workspaceId: string): void;
  // The shared notes whose edits wait on this computer for the server, as last read.
  ownerPendingPaths?(workspaceId: string): readonly string[];
  // Whether an editor here has the shared note at `path` open as its owner.
  ownerHasOpen?(workspaceId: string, path: string): boolean;
  // A Stop the owner-delivery pass sent again finished, as a Stop from the renderer reports.
  notifyOwnerLiveStopped?(workspaceId: string, objectId: string, path: string): void;
  // Opens and closes a note with no window, which starts its live history on this computer.
  startOwnerLiveHistory?(workspaceId: string, path: string): Promise<void>;
  // Runs `leave` between the edits of the editors here that edit the note at `path` live, given their unsent edits.
  // `late` gets the edits that reached them while `leave` ran.
  leaveLiveEditing?<T>(
    workspaceId: string,
    path: string,
    leave: (unsent: Uint8Array[]) => Promise<T>,
    late?: (edits: Uint8Array) => void,
  ): Promise<T>;
}

// A pass starts a document's live history again after this wait, doubled after each start.
const OWNER_HISTORY_START_WAIT_MS = 30_000;
const OWNER_HISTORY_START_MAX_WAIT_MS = 10 * 60_000;
// After this many starts the server still lists, the owner sees why it can't start.
const OWNER_HISTORY_QUIET_STARTS = 3;

export function createOwnerLiveDelivery(dependencies: OwnerLiveDeliveryDependencies) {
  const { engine: ownerEngine, isQuitting, workspaceAuthorities, notifyRenderer } = dependencies;
  let ownerDelivery:
    | (ReturnType<typeof startDesktopOwnerDelivery> & {
        retry?(workspaceId: string): void;
        passed?(workspaceId: string, signal: AbortSignal): Promise<void>;
        catchUp?(
          workspaceId: string,
          objectIds: readonly string[],
          signal: AbortSignal,
        ): Promise<boolean>;
      })
    | undefined;
  let ownerDeliveryConfig: DesktopOwnerDeliveryConfig | undefined;
  let ownerDeliveryModule: typeof import("./desktopOwnerDelivery") | undefined;
  let ownerDeliverySettled = Promise.resolve();
  let ownerDeliveryGeneration = 0;
  let serverOwnerConfig: Awaited<ReturnType<ServerOwnerDelivery["prepare"]>> | undefined;
  const ownerDeliveryStatus = new Map<string, OwnerLiveDeliveryStatus>();
  let serverOwnerUnavailable = false;
  let activeOwnerWorkspace: string | undefined;
  const failedOwnerDocuments = new Map<string, Set<string>>();
  const frozenOwnerDocuments = new Map<string, Set<string>>();
  // When each listed note last ran a pass that opened its connection, by workspace and object.
  const fullOwnerPasses = new Map<string, Map<string, number>>();
  // Notes that take no edits because too many wait to reach the server. The engine lifts it once a pass delivers them.
  const pausedOwnerDocuments = new Map<string, Set<string>>();
  const ownerDeliveryReason = new Map<string, OwnerLiveDeliveryReason>();
  const ownerStopFailures = new Map<
    string,
    Map<string, { objectId: string; path: string; detail: string }>
  >();
  // Notes the server paused for good that this computer holds as paused, from each
  // workspace's last complete read. They take no room until their owner resumes them.
  const ownerLivePauses = new Map<string, OwnerLivePause[]>();
  const ownerLivePausesTried = new Map<string, { objectId: string; state: Uint8Array | null }>();
  // Counts each workspace's Resumes, so a pass that read the pauses before one keeps its answer to itself.
  const ownerLivePauseResumes = new Map<string, number>();
  // A note the server paused takes no room and no delivery turn until its owner resumes it.
  const withoutServerPauses = (workspaceId: string, documents: ListedOwnerDeliveryDocument[]) => {
    const pauses = ownerLivePauses.get(workspaceId) ?? [];
    return documents.filter((document) => !holdsRoom(pauses, document.binding));
  };
  // The ready documents from each workspace's last complete live-host list, for the move guard.
  const liveDocumentPaths = new Map<string, LiveDocumentPath[]>();
  // The owner's open. Each workspace's documents its last list named live or
  // starting; those its owner opened here, in the order of `ownerOpenClock`,
  // which a pass asks the server to host unless a list read after the open
  // names them live or starting; and those whose open the server refused. No
  // pass asks for a refused one again until its owner opens it, or a list
  // names it live after a Resume. These outlive a pass and a restart of delivery.
  const hostedOwnerPaths = new Map<string, Set<string>>();
  const ownerOpened = new Map<string, Map<string, number>>();
  const ownerOpenRefused = new Map<string, Set<string>>();
  // Orders each owner open against the lists passes read.
  let ownerOpenClock = 0;
  // Documents the server cannot host until their live history starts, which a
  // pass starts here with no window. Each waits twice as long after each
  // start, and stops hiding its reason after a failed start or after a few
  // starts the server still lists.
  const ownerHistoryStarts = new Map<
    string,
    Map<string, { starts: number; failures: number; nextAt: number; running: boolean }>
  >();
  const pathsOf = (paths: Map<string, Set<string>>, workspaceId: string) => {
    let set = paths.get(workspaceId);
    if (!set) paths.set(workspaceId, (set = new Set()));
    return set;
  };
  // Documents whose edits the server refused for good, read from the engine's
  // durable queues, so a restart shows them again. Each Try again the owner
  // asked for counts by queue, so a refusal after it is a new incident.
  const ownerQuarantines = new Map<string, OwnerLiveQuarantineRecord[]>();
  const ownerQuarantineReads = new Map<string, number>();
  const pendingPauseRefresh = new Set<string>();
  const ownerQuarantineAttempts = new Map<string, number>();
  const ownerQuarantineHeads = new Map<string, OwnerLiveHeadCache>();
  // Each shared note its owner has open here joins its live room: one connection
  // that carries each edit as it lands and puts the room's unsaved edits on the
  // owner's screen. The pass loop starts and ends rooms, by workspace and object.
  interface OwnerRoom {
    binding: LiveObjectBinding;
    // The room's queue is empty and it waits for an edit.
    idle: boolean;
    // Sends the queue's head now, for entries the engine adds without an edit landing.
    wake?: () => void;
    // The relay took an edit since the room last waited.
    acknowledged: boolean;
    end: AbortController;
    ended: Promise<void>;
  }
  const ownerRooms = new Map<string, Map<string, OwnerRoom>>();
  // A room that closed on its own opens again after this time, by object.
  const ownerRoomRetryAt = new Map<string, number>();
  // Notes a Stop release or a move's catch-up holds: no room opens for them.
  const ownerRoomsHeld = new Map<string, number>();
  // The owner's edits that reached a queue for the server, by workspace.
  const ownerEdits = new Map<string, { count: number; waiters: Set<() => void> }>();
  const ownerEditsOf = (workspaceId: string) => {
    let edits = ownerEdits.get(workspaceId);
    if (!edits) ownerEdits.set(workspaceId, (edits = { count: 0, waiters: new Set() }));
    return edits;
  };
  function endOwnerRooms(workspaceId?: string, objectIds?: readonly string[]): Promise<void> {
    const ending: Promise<void>[] = [];
    for (const [id, rooms] of ownerRooms)
      if (workspaceId === undefined || id === workspaceId)
        for (const [objectId, room] of rooms)
          if (!objectIds || objectIds.includes(objectId)) {
            room.end.abort();
            ending.push(room.ended);
          }
    return Promise.all(ending).then(() => undefined);
  }
  /** Ends the rooms of `objectIds` and keeps them closed while `work` runs. */
  async function withoutOwnerRooms<Result>(
    workspaceId: string,
    objectIds: readonly string[],
    work: () => Promise<Result>,
  ): Promise<Result> {
    for (const id of objectIds) ownerRoomsHeld.set(id, (ownerRoomsHeld.get(id) ?? 0) + 1);
    try {
      await endOwnerRooms(workspaceId, objectIds);
      return await work();
    } finally {
      for (const id of objectIds) {
        const held = (ownerRoomsHeld.get(id) ?? 1) - 1;
        if (held) ownerRoomsHeld.set(id, held);
        else ownerRoomsHeld.delete(id);
      }
    }
  }
  const releaseIncident = (row: Pick<UnwrittenRelease, "objectId" | "binding">) =>
    row.binding
      ? `release:${row.binding.lineageClaimId}:${row.binding.restoreFenceGeneration}`
      : `release:${row.objectId}`;
  const quarantineIncident = (row: OwnerLiveQuarantineRecord) =>
    row.recovery === "unreadable"
      ? `unreadable:${row.outboxId}`
      : row.outboxId !== null
        ? `${row.outboxId}:${row.headDeliveryId}:${ownerQuarantineAttempts.get(row.outboxId) ?? 0}`
        : releaseIncident(row);
  // Refused queues the server keeps for documents it hosts, as each pass last
  // read them from the server's live document list.
  const serverQuarantines = new Map<string, ServerKeptEdits[]>();
  const serverIncident = (row: ServerKeptEdits) => `server:${row.outboxId}:${row.generation}`;
  const setServerQuarantines = (workspaceId: string, rows: ServerKeptEdits[]) => {
    if (JSON.stringify(rows) === JSON.stringify(serverQuarantines.get(workspaceId) ?? [])) return;
    if (rows.length) serverQuarantines.set(workspaceId, rows);
    else serverQuarantines.delete(workspaceId);
    notifyRenderer({ workspaceId });
  };
  const serverQuarantinesOf = (workspaceId: string) =>
    dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId)
      ? (serverQuarantines.get(workspaceId) ?? [])
      : [];
  // A server action on a row the server answers changed drops the row until
  // the next pass lists the current one. A Try again it refuses for an earlier
  // copy's edits marks the row earlier and keeps its copy status.
  async function serverKeptEditsAction<Result>(
    workspaceId: string,
    row: ServerKeptEdits,
    work: () => Promise<Result>,
  ): Promise<Result> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ServerKeptEditsConflict)
        setServerQuarantines(
          workspaceId,
          serverQuarantinesOf(workspaceId).flatMap((candidate) =>
            candidate.generation !== row.generation
              ? [candidate]
              : error.earlier
                ? [{ ...candidate, earlier: true as const }]
                : [],
          ),
        );
      throw error;
    }
  }
  // One request to the server as the workspace's owner.
  async function withServerSession<Result>(
    workspaceId: string,
    work: (
      session: NonNullable<Awaited<ReturnType<ServerOwnerDelivery["connect"]>>>,
      signal: AbortSignal,
    ) => Promise<Result>,
  ) {
    const server = dependencies.serverOwnerDelivery;
    const unreachable = () =>
      new Error(
        "dohc could not reach your kept edits on the server. Check that you are signed in, then try again.",
      );
    if (
      !server ||
      !workspaceAuthorities.withOperation ||
      !server.workspaceIds().includes(workspaceId)
    )
      throw unreachable();
    return workspaceAuthorities.withOperation(workspaceId, async (operation) => {
      const session = await server.connect(operation.workspace, operation.signal);
      if (!session) throw unreachable();
      return work(session, AbortSignal.any([operation.signal, session.signal]));
    });
  }
  // Returns its own rows, which the caller can trust even when a later read owns the cache.
  // A queue `strict` names must be read, or the read fails and the cache keeps the last answer.
  async function readOwnerQuarantinesInto(
    workspaceId: string,
    outbox: Pick<OwnerOutbox, "readQuarantines">,
    strict?: (binding: LiveObjectBinding) => boolean,
  ): Promise<OwnerLiveQuarantineRecord[]> {
    const read = (ownerQuarantineReads.get(workspaceId) ?? 0) + 1;
    ownerQuarantineReads.set(workspaceId, read);
    const heads = ownerQuarantineHeads.get(workspaceId) ?? new Map();
    ownerQuarantineHeads.set(workspaceId, heads);
    const rows = await outbox.readQuarantines({
      heads,
      unwritten: await dependencies.ownerLiveReleases.list(workspaceId),
      ...(strict ? { strict } : {}),
    });
    // A later read owns the answer.
    if (ownerQuarantineReads.get(workspaceId) !== read) return rows;
    pendingPauseRefresh.delete(workspaceId);
    const before = JSON.stringify(ownerQuarantines.get(workspaceId) ?? []);
    if (rows.length) ownerQuarantines.set(workspaceId, rows);
    else ownerQuarantines.delete(workspaceId);
    if (JSON.stringify(rows) !== before) notifyRenderer({ workspaceId });
    return rows;
  }
  // Both transitions consume this generation's queue. If its head is unreadable,
  // fail before the engine takes the edits out of the queue.
  async function keepRefusedEdits(
    workspaceId: string,
    outbox: OwnerOutbox,
    binding: LiveObjectBinding,
    action: "release" | "pause",
  ) {
    const kept = (
      await readOwnerQuarantinesInto(
        workspaceId,
        outbox,
        (queue) => queue.objectId === binding.objectId && sameGeneration(queue, binding),
      )
    ).find(
      (row) =>
        row.objectId === binding.objectId &&
        !row.saveOnly &&
        row.outboxId !== null &&
        sameGeneration(row.binding, binding),
    );
    if (kept?.recovery === "unreadable")
      throw new Error(`dohc could not read the edits it kept for ${kept.path}.`);
    if (!kept?.outboxId) return undefined;
    const release = {
      workspaceId,
      objectId: binding.objectId,
      path: kept.path,
      reason: kept.reason,
      binding,
      headDeliveryId: kept.headDeliveryId,
      retry: action === "release",
    };
    // Checked before the whole queue is read; the put checks its edits too, under its lock.
    const earlier = keptEarlierRelease(
      await dependencies.ownerLiveReleases.list(workspaceId),
      release,
    );
    if (earlier) throw keptEarlierError(earlier.path);
    const { liveRecoveryPackage } = await import("./ownerLiveRecoveryCopy");
    const queue = await outbox.readQueue(kept);
    const snapshot = recoverySnapshot(queue);
    const created = await dependencies.ownerLiveReleases.put(
      { ...release, snapshot },
      JSON.stringify(
        liveRecoveryPackage(queue, {
          path: kept.path,
          reason: kept.reason,
          storedOn: "this-computer",
        }),
      ),
    );
    return { binding, headDeliveryId: kept.headDeliveryId, snapshot, created };
  }
  function pauseOwnerNote(
    workspaceId: string,
    outbox: OwnerOutbox,
  ): OwnerOutbox["client"]["ownerYDocPause"] {
    return async (request, input, signal) => {
      const kept = await keepRefusedEdits(workspaceId, outbox, input.binding, "pause");
      if (!kept) return outbox.client.ownerYDocPause(request, input, signal);
      const aborted = signal?.aborted;
      try {
        signal?.throwIfAborted();
        return await outbox.client.ownerYDocPause(
          request,
          { ...input, keptSnapshot: kept.snapshot },
          signal,
        );
      } catch (error) {
        // On a lost reply the queue may already be gone. Undo only our own
        // preparation when we know the engine did not take the edits.
        if (
          kept.created &&
          (aborted ||
            (error instanceof EngineRequestError &&
              [
                "owner-outbox-accepted-state-incomplete",
                "owner-stop-conflict",
                "owner-stop-restore-pending",
              ].includes(error.message)))
        ) {
          await dependencies.ownerLiveReleases
            .remove(workspaceId, input.binding.objectId, kept)
            .catch((cleanup: unknown) =>
              console.error("[desktop] paused edits cleanup failed:", cleanup),
            );
        }
        throw error;
      } finally {
        // A lost reply may still have consumed the queue. Retry a failed
        // read on the next pass even if no note remains to deliver.
        pendingPauseRefresh.add(workspaceId);
        await readQuarantinesAfterPass(workspaceId, outbox);
      }
    };
  }
  /**
   * Releases a Stop's queue into the document. For refused edits, a recovery
   * package and a record are written first: once the release commits, the
   * queue is gone, and they keep the notice, its Try again and Save recovery
   * copy until the file holds the edits, or a recovery copy does. With the
   * server's `journal`, the saves this computer has not applied come first,
   * so the release writes every one through `acceptedCursor`.
   */
  async function releaseOwnerLiveStop(
    workspaceId: string,
    outbox: OwnerOutbox,
    binding: LiveObjectBinding,
    acceptedCursor: number,
    signal?: AbortSignal,
    journal?: OwnerJournalRead,
  ) {
    return withoutOwnerRooms(workspaceId, [binding.objectId], () =>
      releaseHeld(workspaceId, outbox, binding, acceptedCursor, signal, journal),
    );
  }
  async function releaseHeld(
    workspaceId: string,
    outbox: OwnerOutbox,
    binding: LiveObjectBinding,
    acceptedCursor: number,
    signal?: AbortSignal,
    journal?: OwnerJournalRead,
  ) {
    const { client, handle: workspaceHandle } = outbox;
    if (journal) {
      const request = { id: 0, workspace: workspaceHandle, deadlineMs: 30_000 };
      const stop = (await client.ownerYDocStopList(request, signal)).find((row) =>
        sameBinding(row.binding ?? null, binding),
      );
      // A release still behind the server's last save records the server's answer and waits.
      if (stop)
        await catchUpFromJournal({
          client,
          workspaceHandle,
          target: { binding, relayDatabaseNamespace: stop.relayDatabaseNamespace },
          read: journal,
          signal: signal ?? AbortSignal.any([]),
          through: acceptedCursor,
        }).catch((error: unknown) => {
          if (signal?.aborted) throw error;
          console.error("[desktop] owner journal catch-up failed:", binding.objectId, error);
        });
    }
    const kept = await keepRefusedEdits(workspaceId, outbox, binding, "release");
    const keptSnapshot = kept?.snapshot;
    // The engine's Stop keeps the snapshot of the edits its release took, which names this record.
    const released = await client.ownerYDocRelease(
      { id: 0, workspace: workspaceHandle, deadlineMs: 30_000 },
      binding,
      dependencies.localPersonId(),
      { acceptedCursor, ...(keptSnapshot === undefined ? {} : { keptSnapshot }) },
      signal,
    );
    // A release that waits leaves the edits in their queue, whose row speaks for them.
    if (released.state !== "released") {
      if (kept)
        await dependencies.ownerLiveReleases
          .remove(workspaceId, binding.objectId, kept)
          .catch((error: unknown) =>
            console.error(
              "[desktop] owner kept-edits record cleanup failed:",
              binding.objectId,
              error,
            ),
          );
      throw new OwnerJournalPending();
    }
    // A written file ends the record of the edits this release took.
    if (released.materialized === true)
      await dependencies.ownerLiveReleases.written(workspaceId, binding.objectId, {
        binding,
        snapshot: released.keptSnapshot ?? null,
      });
    return released;
  }
  async function refreshOwnerLiveQuarantines(workspace: EngineWorkspace): Promise<void> {
    await ownerEngine.runIfReady(workspace, (outbox) =>
      readOwnerQuarantinesInto(workspace.workspaceId, outbox),
    );
  }
  // A failed read keeps the last answer: the queues are still on this computer.
  // A room's read that ends with the room says nothing.
  const readQuarantinesAfterPass = (
    workspaceId: string,
    outbox: Pick<OwnerOutbox, "readQuarantines">,
    roomSignal?: AbortSignal,
  ) =>
    readOwnerQuarantinesInto(workspaceId, outbox).catch((error) => {
      if (!roomSignal?.aborted)
        console.error("[desktop] owner live quarantine read failed:", error);
    });
  // A refusal starts or renews a quarantine; one already read as waiting stays
  // as read. An acceptance can end only a quarantine already read.
  const quarantinesMayChange = (workspaceId: string, objectId: string, outcome: string) => {
    const recovery = ownerQuarantines
      .get(workspaceId)
      ?.find((row) => row.objectId === objectId && !row.saveOnly)?.recovery;
    return outcome === "frozen"
      ? recovery === undefined || recovery === "retrying"
      : outcome === "acknowledged" && recovery !== undefined;
  };
  const refusedPaths = (workspaceId: string) =>
    new Set(
      (ownerQuarantines.get(workspaceId) ?? [])
        .filter((row) => !row.saveOnly)
        .map((row) => row.path),
    );
  const setOwnerDeliveryStatus = (
    workspaceId: string,
    status: OwnerLiveDeliveryStatus | undefined,
    reason?: OwnerLiveDeliveryReason,
    logCause?: string,
  ) => {
    if (
      ownerDeliveryStatus.get(workspaceId) === status &&
      ownerDeliveryReason.get(workspaceId) === reason
    )
      return;
    if (status === "retrying")
      console.warn(
        `[desktop] owner live editing of workspace ${workspaceId} is retrying: ${reason ?? logCause ?? "unknown"}`,
      );
    if (status) ownerDeliveryStatus.set(workspaceId, status);
    else ownerDeliveryStatus.delete(workspaceId);
    if (reason) ownerDeliveryReason.set(workspaceId, reason);
    else ownerDeliveryReason.delete(workspaceId);
    dependencies.notifyOwnerDeliveryChanged?.(workspaceId);
  };
  function stopOwnerDelivery(): Promise<void> {
    ownerDeliveryGeneration += 1;
    for (const id of ownerDeliveryStatus.keys()) setOwnerDeliveryStatus(id, undefined);
    failedOwnerDocuments.clear();
    frozenOwnerDocuments.clear();
    fullOwnerPasses.clear();
    pausedOwnerDocuments.clear();
    ownerStopFailures.clear();
    liveDocumentPaths.clear();
    ownerHistoryStarts.clear();
    ownerRoomRetryAt.clear();
    const previous = ownerDelivery;
    ownerDelivery = undefined;
    const rooms = [...ownerRooms.values()].some((open) => open.size) ? endOwnerRooms() : undefined;
    if (previous || rooms)
      ownerDeliverySettled = Promise.all([ownerDeliverySettled, rooms, previous?.stop()]).then(
        () => undefined,
      );
    return ownerDeliverySettled;
  }
  function startOwnerDelivery(): void {
    const settled = stopOwnerDelivery(),
      generation = ownerDeliveryGeneration;
    void settled
      .then(() => {
        const server = dependencies.serverOwnerDelivery;
        if (
          server &&
          serverOwnerConfig &&
          generation === ownerDeliveryGeneration &&
          !isQuitting()
        ) {
          const profile = serverOwnerConfig;
          // At most one owner open per pass, of a document this computer holds an
          // owner binding for and the list names neither live nor starting: first
          // one its owner opened before the list was read, then one whose edits
          // wait here. The next pass reads the list it changed.
          const ownerOpenTurn = async (
            workspaceId: string,
            session: ServerOwnerSession,
            rows: readonly { path: string; status: string }[],
            listedAt: number,
            signal: AbortSignal,
            check: () => void,
          ) => {
            const current = server.workspaceIds();
            for (const paths of [hostedOwnerPaths, ownerOpened, ownerOpenRefused])
              for (const id of paths.keys()) if (!current.includes(id)) paths.delete(id);
            const hosted = new Set(
              rows
                .filter((row) => row.status === "ready" || row.status === "preparing")
                .map((row) => row.path),
            );
            hostedOwnerPaths.set(workspaceId, hosted);
            const refused = pathsOf(ownerOpenRefused, workspaceId),
              opened = ownerOpened.get(workspaceId) ?? new Map<string, number>();
            for (const path of refused) if (hosted.has(path)) refused.delete(path);
            // An open made after this list was read waits for the next list.
            for (const [path, at] of opened)
              if (at < listedAt && (hosted.has(path) || refused.has(path))) opened.delete(path);
            let path = [...opened].find(([, at]) => at < listedAt)?.[0];
            path ??= (dependencies.ownerPendingPaths?.(workspaceId) ?? []).find(
              (candidate) => !hosted.has(candidate) && !refused.has(candidate),
            );
            if (path === undefined) return;
            const at = opened.get(path);
            const answer = await session.open(path, signal);
            check();
            // The owner opened it again while this was asked: that open stays, and this answer records nothing.
            const now = ownerOpened.get(workspaceId);
            if (now?.get(path) !== at) return;
            now?.delete(path);
            if (answer === "refused") refused.add(path);
          };
          // Starts one due document's live history, without waiting for it. Answers the
          // documents a start may still help, whose "can't start" reason the owner doesn't see.
          const ownerHistoryTurn = (
            workspaceId: string,
            rows: readonly { path: string; status: string; reason?: unknown }[],
          ) => {
            const start = dependencies.startOwnerLiveHistory;
            const states =
              ownerHistoryStarts.get(workspaceId) ??
              new Map<
                string,
                { starts: number; failures: number; nextAt: number; running: boolean }
              >();
            ownerHistoryStarts.set(workspaceId, states);
            const waiting = new Set(
              rows
                .filter(
                  (row) =>
                    row.status === "unavailable" && row.reason === "live-document-without-lineage",
                )
                .map((row) => row.path),
            );
            for (const path of states.keys()) if (!waiting.has(path)) states.delete(path);
            if (!start) return new Set<string>();
            const now = Date.now();
            for (const path of waiting)
              if (!states.has(path))
                states.set(path, { starts: 0, failures: 0, nextAt: 0, running: false });
            const due = [...waiting].find((path) => {
              const state = states.get(path)!;
              return !state.running && state.nextAt <= now;
            });
            if (due !== undefined) {
              const path = due,
                state = states.get(path)!;
              state.running = true;
              state.starts++;
              void start(workspaceId, path)
                .catch((error: unknown) => {
                  state.failures++;
                  console.error("[desktop] owner live history start failed:", error);
                })
                .finally(() => {
                  state.running = false;
                  state.nextAt =
                    Date.now() +
                    Math.min(
                      OWNER_HISTORY_START_WAIT_MS * 2 ** (state.starts - 1),
                      OWNER_HISTORY_START_MAX_WAIT_MS,
                    );
                });
            }
            return new Set(
              [...waiting].filter((path) => {
                const state = states.get(path)!;
                return (
                  state.failures === 0 &&
                  (state.running || state.starts < OWNER_HISTORY_QUIET_STARTS)
                );
              }),
            );
          };
          // A note's room runs beside the pass loop. It takes the workspace session one
          // engine call at a time, so closing the workspace never waits for it.
          const startOwnerRoom = (
            workspaceId: string,
            document: ListedOwnerDeliveryDocument,
            documents: ListedOwnerDeliveryDocument[],
          ) => {
            const withOperation = workspaceAuthorities.withOperation?.bind(workspaceAuthorities);
            if (!withOperation) return;
            const objectId = document.binding.objectId,
              end = new AbortController(),
              room: OwnerRoom = {
                binding: document.binding,
                idle: false,
                acknowledged: false,
                end,
                ended: Promise.resolve(),
              };
            const rooms = ownerRooms.get(workspaceId) ?? new Map<string, OwnerRoom>();
            ownerRooms.set(workspaceId, rooms.set(objectId, room));
            const ended = () => new Error("This live editing session ended.");
            const waited = () => {
              // A room that waits for an edit has sent every one, so its note takes edits again.
              // A pass can't see this: its turn wakes the room before it looks.
              const unpaused =
                room.idle &&
                pausedOwnerDocuments.get(workspaceId)?.delete(document.binding.currentPath);
              // The next pass sets the workspace's status without the pause.
              if (unpaused) ownerDelivery?.retry?.(workspaceId);
              if (!room.acknowledged && !unpaused) return;
              notifyRenderer({ workspaceId });
              if (!room.acknowledged) return;
              room.acknowledged = false;
              dependencies.notifyOwnerDraftsChanged?.(workspaceId);
            };
            room.ended = (async () => {
              try {
                await withOperation(workspaceId, async (operation) => {
                  const session = await server.connect(
                    operation.workspace,
                    AbortSignal.any([end.signal, operation.signal]),
                  );
                  if (!session) return;
                  const signal = AbortSignal.any([end.signal, operation.signal, session.signal]);
                  const outbox = await ownerEngine.attach(operation.workspace);
                  if (!outbox) return;
                  const assertCurrent = () => {
                    signal.throwIfAborted();
                    operation.assertCurrent();
                    session.assertCurrent();
                    outbox.assertCurrent();
                    if (generation !== ownerDeliveryGeneration || isQuitting()) throw ended();
                  };
                  assertCurrent();
                  const outcome = await outbox.deliver({
                    document,
                    config: { ...profile, relayUrl: session.relayUrl, documents },
                    signal,
                    bearer: session.bearer,
                    accountId: session.accountId,
                    assertCurrent,
                    lasting: {
                      count: () => ownerEditsOf(workspaceId).count,
                      landed: (seen, landedSignal) =>
                        new Promise<void>((resolve, reject) => {
                          const edits = ownerEditsOf(workspaceId);
                          if (edits.count > seen) return resolve();
                          landedSignal.throwIfAborted();
                          room.idle = true;
                          waited();
                          const wake = () => {
                            room.idle = false;
                            room.wake = undefined;
                            edits.waiters.delete(wake);
                            landedSignal.removeEventListener("abort", stop);
                            resolve();
                          };
                          const stop = () => {
                            room.idle = false;
                            room.wake = undefined;
                            edits.waiters.delete(wake);
                            reject(landedSignal.reason);
                          };
                          edits.waiters.add(wake);
                          room.wake = wake;
                          landedSignal.addEventListener("abort", stop, { once: true });
                        }),
                      acknowledged: () => {
                        room.acknowledged = true;
                      },
                    },
                  });
                  waited();
                  if (quarantinesMayChange(workspaceId, objectId, outcome))
                    await readQuarantinesAfterPass(workspaceId, outbox, end.signal);
                });
              } catch (error) {
                if (!end.signal.aborted) console.error("[desktop] owner live room failed:", error);
              } finally {
                if (rooms.get(objectId) === room) rooms.delete(objectId);
                // A room that closed on its own waits, and a pass takes its note meanwhile.
                if (!end.signal.aborted && generation === ownerDeliveryGeneration) {
                  ownerRoomRetryAt.set(objectId, Date.now() + profile.retryDelayMs * 5);
                  ownerDelivery?.retry?.(workspaceId);
                }
              }
            })();
          };
          // Rooms for the listed notes their owner has open here, except those refused or held.
          const syncOwnerRooms = (
            workspaceId: string,
            documents: ListedOwnerDeliveryDocument[],
          ) => {
            const ownerHasOpen = dependencies.ownerHasOpen;
            if (!ownerHasOpen) return;
            const refused = refusedPaths(workspaceId),
              frozen = frozenOwnerDocuments.get(workspaceId),
              now = Date.now();
            const wanted = (document: ListedOwnerDeliveryDocument) => {
              const path = document.binding.currentPath;
              return (
                !ownerRoomsHeld.has(document.binding.objectId) &&
                !refused.has(path) &&
                !frozen?.has(path) &&
                ownerHasOpen(workspaceId, path)
              );
            };
            const rooms = ownerRooms.get(workspaceId);
            for (const [objectId, room] of rooms ?? []) {
              const listed = documents.find((document) => document.binding.objectId === objectId);
              if (!listed || !sameBinding(listed.binding, room.binding) || !wanted(listed))
                room.end.abort();
            }
            for (const document of documents) {
              const objectId = document.binding.objectId,
                retryAt = ownerRoomRetryAt.get(objectId) ?? 0;
              if (retryAt > now || ownerRooms.get(workspaceId)?.has(objectId)) continue;
              ownerRoomRetryAt.delete(objectId);
              if (wanted(document)) startOwnerRoom(workspaceId, document, documents);
            }
          };
          ownerDelivery = startServerOwnerDelivery({
            workspaceIds: () => server.workspaceIds(),
            ...profile,
            onError: (error) => console.error("[desktop] server owner delivery failed:", error),
            runPass: async (workspaceId, index, lifetime, fresh) => {
              if (!workspaceAuthorities.withOperation)
                throw new Error("This build is missing a dependency required for live editing.");
              activeOwnerWorkspace = workspaceId;
              try {
                return await workspaceAuthorities.withOperation(workspaceId, async (operation) => {
                  const session = await server.connect(
                    operation.workspace,
                    AbortSignal.any([lifetime, operation.signal]),
                  );
                  if (!session) {
                    setOwnerDeliveryStatus(workspaceId, undefined);
                    return { documentCount: 0, acknowledged: false };
                  }
                  const signal = AbortSignal.any([lifetime, operation.signal, session.signal]);
                  const check = () => {
                    signal.throwIfAborted();
                    operation.assertCurrent();
                    session.assertCurrent();
                    if (generation !== ownerDeliveryGeneration || isQuitting())
                      throw new Error("This live editing session ended.");
                  };
                  check();
                  try {
                    try {
                      await ownerEngine.run(operation.workspace, async (outbox) => {
                        let stopsChanged = false;
                        await reconcileOwnerLiveStops({
                          client: outbox.client,
                          workspaceHandle: outbox.handle,
                          workspaceId,
                          signal,
                          release: (target, acceptedCursor, releaseSignal) =>
                            releaseOwnerLiveStop(
                              workspaceId,
                              outbox,
                              target,
                              acceptedCursor,
                              releaseSignal,
                              (after, pageSignal) => session.journal(target, after, pageSignal),
                            ),
                          onError: (row, error) => {
                            stopsChanged = true;
                            const failures = ownerStopFailures.get(workspaceId) ?? new Map();
                            const detail = error instanceof Error ? error.message : String(error);
                            failures.set(row.document.objectId, {
                              objectId: row.document.objectId,
                              path: row.document.currentPath,
                              detail,
                            });
                            ownerStopFailures.set(workspaceId, failures);
                            notifyRenderer({ workspaceId });
                          },
                          onComplete: (row) => {
                            stopsChanged = true;
                            dependencies.notifyOwnerLiveStopped?.(
                              workspaceId,
                              row.document.objectId,
                              row.document.currentPath,
                            );
                            if (ownerStopFailures.get(workspaceId)?.delete(row.document.objectId))
                              notifyRenderer({ workspaceId });
                          },
                          retire: session.retire,
                          assertCurrent: () => {
                            check();
                            outbox.assertCurrent();
                          },
                        });
                        // A Stop that finished or failed in the background changes what the
                        // notices say, even when no live document remains to deliver.
                        if (stopsChanged || pendingPauseRefresh.has(workspaceId))
                          await readQuarantinesAfterPass(workspaceId, outbox);
                      });
                    } catch (error) {
                      check();
                      console.error("[desktop] owner Stop discovery failed:", error);
                    }
                    // A pass holding an owner's open reads a list made after it.
                    const listedAt = ++ownerOpenClock;
                    const response = await session.documents(
                      signal,
                      fresh || (ownerOpened.get(workspaceId)?.size ?? 0) > 0,
                    );
                    check();
                    // A scan that does not complete keeps the last complete answer: the edits are still on the server.
                    try {
                      const kept = await readServerKeptEdits(response, (after) =>
                        session.keptEditsPage(after, signal),
                      );
                      check();
                      setServerQuarantines(workspaceId, kept);
                    } catch (error) {
                      check();
                      console.error("[desktop] server kept edits list failed:", error);
                    }
                    const listed = readyOwnerDeliveryDocuments(response, workspaceId);
                    check();
                    liveDocumentPaths.set(workspaceId, listedOwnerDeliveryPaths(response, listed));
                    // An older server sends neither answer, so only `false` skips a read.
                    const { hasPauses, hasEditShares } = response as {
                      hasPauses?: unknown;
                      hasEditShares?: unknown;
                    };
                    try {
                      if (hasEditShares === false) session.noRefusals();
                      else await session.refusals(signal);
                    } catch (error) {
                      check();
                      console.error("[desktop] owner live refusal discovery failed:", error);
                    }
                    try {
                      const resumes = ownerLivePauseResumes.get(workspaceId) ?? 0;
                      const pauses = hasPauses === false ? [] : await session.livePauses(signal);
                      check();
                      const { existsInWorkspace } = await import("./ownerLiveRecoveryCopy");
                      await ownerEngine.run(operation.workspace, async (outbox) => {
                        const settled = await settleOwnerLivePauses({
                          pauses,
                          previous: ownerLivePauses.get(workspaceId) ?? [],
                          tried: ownerLivePausesTried,
                          pause: pauseOwnerNote(workspaceId, outbox),
                          documents: listed,
                          client: outbox.client,
                          workspaceHandle: outbox.handle,
                          relay: {
                            copy: (pause, copySignal) =>
                              session.livePauseCopy(
                                pause.pauseId,
                                pause.copy?.byteLength ?? 0,
                                copySignal,
                              ),
                            copyWritten: session.livePauseCopyWritten,
                          },
                          writes: {
                            exists: existsInWorkspace(operation.workspace),
                            create: (relative, text) =>
                              createDurableFile(operation.workspace.rootPath, relative, text),
                          },
                          leaveLiveEditing: (path, leave, late) =>
                            dependencies.leaveLiveEditing
                              ? dependencies.leaveLiveEditing(workspaceId, path, leave, late)
                              : leave([]),
                          render: (state) =>
                            dependencies.documentProjection.run({ kind: "file", state }),
                          signal,
                          onError: (pause, error) =>
                            console.error("[desktop] a paused note could not be settled:", error),
                        });
                        check();
                        if (
                          resumes === (ownerLivePauseResumes.get(workspaceId) ?? 0) &&
                          JSON.stringify(settled) !==
                            JSON.stringify(ownerLivePauses.get(workspaceId) ?? [])
                        ) {
                          ownerLivePauses.set(workspaceId, settled);
                          notifyRenderer({ workspaceId });
                        }
                      });
                    } catch (error) {
                      check();
                      console.error("[desktop] paused notes discovery failed:", error);
                    }
                    const documents = withoutServerPauses(workspaceId, listed);
                    syncOwnerRooms(workspaceId, documents);
                    const { documents: listedRows, diverged } = response as {
                      documents: {
                        path: string;
                        status: string;
                        reason?: unknown;
                        objectId?: unknown;
                        historyHeld?: unknown;
                      }[];
                      diverged?: unknown;
                    };
                    // Before the open turn, which would host again a note it still holds.
                    try {
                      await ownerEngine.run(operation.workspace, async (outbox) => {
                        let released = false;
                        await releaseRetiredOwnerNotes({
                          client: outbox.client,
                          workspaceHandle: outbox.handle,
                          workspaceId,
                          signal,
                          listed: new Set(
                            listedRows.flatMap((row) =>
                              typeof row.objectId === "string" ? [row.objectId] : [],
                            ),
                          ),
                          journal: session.journal,
                          release: (target, acceptedCursor, releaseSignal) =>
                            releaseOwnerLiveStop(
                              workspaceId,
                              outbox,
                              target,
                              acceptedCursor,
                              releaseSignal,
                            ),
                          assertCurrent: () => {
                            check();
                            outbox.assertCurrent();
                          },
                          onComplete: (row) => {
                            released = true;
                            dependencies.notifyOwnerLiveStopped?.(
                              workspaceId,
                              row.document.objectId,
                              row.document.currentPath,
                            );
                            if (ownerStopFailures.get(workspaceId)?.delete(row.document.objectId))
                              notifyRenderer({ workspaceId });
                          },
                        });
                        if (released) await readQuarantinesAfterPass(workspaceId, outbox);
                      });
                    } catch (error) {
                      check();
                      console.error("[desktop] owner release of retired notes failed:", error);
                    }
                    try {
                      await ownerOpenTurn(
                        workspaceId,
                        session,
                        listedRows,
                        listedAt,
                        signal,
                        check,
                      );
                    } catch (error) {
                      check();
                      console.error("[desktop] owner live open failed:", error);
                    }
                    // A document whose live history this computer is starting reads as starting.
                    const starting = ownerHistoryTurn(workspaceId, listedRows);
                    const rows = listedRows.map((row) =>
                      starting.has(row.path) && row.status === "unavailable"
                        ? { path: row.path, status: "preparing" }
                        : row,
                    );
                    const preparing = rows.some((row) => row.status === "preparing");
                    // The server reports a diverged copy even after its owner stopped every document.
                    const unavailable =
                      diverged === true || rows.some((row) => row.status === "unavailable");
                    const unavailableFor = (reason: OwnerLiveDeliveryReason) =>
                      rows.some((row) => row.status === "unavailable" && row.reason === reason);
                    const historyHeld = rows.some(
                      (row) => row.status === "ready" && "historyHeld" in row,
                    );
                    const reason =
                      diverged === true
                        ? "session-host-diverged"
                        : (
                            [
                              "session-host-diverged",
                              "note-format-old",
                              "live-seed-fidelity-refused",
                              "live-document-without-lineage",
                              "session-host-refused",
                              "live-edit-unadmitted",
                              "conflict-parent-withheld",
                              "live-history-over-budget",
                              "live-start-failing",
                              "workspace-changed",
                              "document-unavailable",
                            ] as const
                          ).find(unavailableFor);
                    const ownerMustAct =
                      reason === "session-host-diverged" ||
                      reason === "note-format-old" ||
                      reason === "live-document-without-lineage" ||
                      reason === "live-seed-fidelity-refused" ||
                      reason === "session-host-refused" ||
                      reason === "live-edit-unadmitted" ||
                      reason === "conflict-parent-withheld" ||
                      reason === "live-history-over-budget";
                    const failures = failedOwnerDocuments.get(workspaceId) ?? new Set<string>();
                    const frozen = frozenOwnerDocuments.get(workspaceId) ?? new Set<string>();
                    for (const path of failures)
                      if (!documents.some((document) => document.binding.currentPath === path))
                        failures.delete(path);
                    for (const path of frozen)
                      if (!documents.some((document) => document.binding.currentPath === path))
                        frozen.delete(path);
                    const paused = pausedOwnerDocuments.get(workspaceId) ?? new Set<string>();
                    // The renderer keeps a paused note read-only until it reads the list again.
                    // A size check would miss one leaving while another pauses during the pass.
                    let unpaused = false;
                    for (const path of paused)
                      if (!documents.some((document) => document.binding.currentPath === path)) {
                        paused.delete(path);
                        unpaused = true;
                      }
                    failedOwnerDocuments.set(workspaceId, failures);
                    frozenOwnerDocuments.set(workspaceId, frozen);
                    if (!documents.length) {
                      if (unpaused) notifyRenderer({ workspaceId });
                      setOwnerDeliveryStatus(
                        workspaceId,
                        unavailable || historyHeld
                          ? "retrying"
                          : preparing
                            ? "preparing"
                            : undefined,
                        reason ?? (historyHeld ? "live-history-held" : undefined),
                      );
                      return { documentCount: 0, acknowledged: false };
                    }
                    const document = documents[index % documents.length]!;
                    const fullPasses =
                      fullOwnerPasses.get(workspaceId) ?? new Map<string, number>();
                    for (const objectId of fullPasses.keys())
                      if (!documents.some((listed) => listed.binding.objectId === objectId))
                        fullPasses.delete(objectId);
                    fullOwnerPasses.set(workspaceId, fullPasses);
                    // A head the list got wrong lasts until the note's first turn after
                    // OWNER_FULL_PASS_MS: that turn, and any turn after a failed pass, opens the connection.
                    const passStartedMs = Date.now(),
                      sinceFullMs =
                        passStartedMs - (fullPasses.get(document.binding.objectId) ?? -Infinity);
                    const fullPass =
                      failures.has(document.binding.currentPath) ||
                      !(sinceFullMs >= 0 && sinceFullMs < OWNER_FULL_PASS_MS);
                    const room = ownerRooms.get(workspaceId)?.get(document.binding.objectId);
                    const roomUp = room?.end.signal.aborted === false;
                    // A note in its room delivers there. Its turn wakes the room for an entry the
                    // engine queued itself, such as a Collection adoption.
                    if (roomUp) room.wake?.();
                    const result = roomUp
                      ? ("room" as const)
                      : await ownerEngine.run(operation.workspace, async (outbox) => {
                          const assertCurrent = () => {
                            check();
                            outbox.assertCurrent();
                          };
                          assertCurrent();
                          const outcome = await outbox.deliver({
                            document,
                            config: { ...profile, relayUrl: session.relayUrl, documents },
                            signal,
                            bearer: session.bearer,
                            accountId: session.accountId,
                            assertCurrent,
                            onEnrolled: async () => {
                              await readQuarantinesAfterPass(workspaceId, outbox);
                            },
                            ...(fullPass || document.head === undefined
                              ? {}
                              : { serverHead: document.head }),
                          });
                          if (quarantinesMayChange(workspaceId, document.binding.objectId, outcome))
                            await readQuarantinesAfterPass(workspaceId, outbox);
                          return outcome;
                        });
                    check();
                    // A document the server refused names itself in its own notice. It
                    // is not retrying, and the rest of the workspace keeps delivering.
                    const path = document.binding.currentPath;
                    if (fullPass && result !== "retry")
                      fullPasses.set(document.binding.objectId, passStartedMs);
                    const blocked = result === "frozen" && !refusedPaths(workspaceId).has(path);
                    if (result === "retry" || blocked) failures.add(path);
                    else failures.delete(path);
                    if (blocked) frozen.add(path);
                    else if (result !== "retry") frozen.delete(path);
                    // A pass delivers one waiting edit, so only an empty queue takes edits again,
                    // as does a room's that waits for an edit.
                    // A refused queue, which this pass may have found, has its own notice.
                    const idleRooms = new Set(
                      [...(ownerRooms.get(workspaceId)?.values() ?? [])].flatMap((room) =>
                        room.idle ? [room.binding.currentPath] : [],
                      ),
                    );
                    for (const pausedPath of paused)
                      if (
                        (pausedPath === path && result === "empty") ||
                        idleRooms.has(pausedPath) ||
                        refusedPaths(workspaceId).has(pausedPath)
                      ) {
                        paused.delete(pausedPath);
                        unpaused = true;
                      }
                    if (result === "acknowledged" || result === "frozen") {
                      notifyRenderer({ workspaceId });
                      dependencies.notifyOwnerDraftsChanged?.(workspaceId);
                    } else if (unpaused) notifyRenderer({ workspaceId });
                    // Another note can pause for the first time while this delivery is in flight.
                    const pausedCount = pausedOwnerDocuments.get(workspaceId)?.size;
                    setOwnerDeliveryStatus(
                      workspaceId,
                      failures.size || pausedCount || unavailable || historyHeld
                        ? "retrying"
                        : preparing
                          ? "preparing"
                          : "active",
                      frozen.size && !ownerMustAct
                        ? "document-unavailable"
                        : pausedCount && !reason
                          ? "unsent-edits-limit"
                          : (reason ??
                            (historyHeld && !failures.size ? "live-history-held" : undefined)),
                      unavailable
                        ? "the server lists a document it can't host now"
                        : "a document's delivery asks to retry",
                    );
                    return {
                      documentCount: documents.length,
                      acknowledged: result === "acknowledged",
                    };
                  } catch (error) {
                    if (
                      !operation.signal.aborted &&
                      !session.signal.aborted &&
                      generation === ownerDeliveryGeneration &&
                      !isQuitting()
                    ) {
                      const previous = ownerDeliveryReason.get(workspaceId);
                      setOwnerDeliveryStatus(
                        workspaceId,
                        "retrying",
                        error instanceof OwnerLiveDiscoveryError
                          ? error.reason
                          : previous === "live-hosting-unavailable" ||
                              previous === "server-unreachable"
                            ? undefined
                            : previous,
                        error instanceof Error ? error.message : "a pass failed",
                      );
                    }
                    throw error;
                  }
                });
              } finally {
                activeOwnerWorkspace = undefined;
              }
            },
            runTargetedPass: async (workspaceId, objectIds, lifetime) => {
              if (!workspaceAuthorities.withOperation) return false;
              activeOwnerWorkspace = workspaceId;
              try {
                return await workspaceAuthorities.withOperation(workspaceId, async (operation) => {
                  const session = await server.connect(
                    operation.workspace,
                    AbortSignal.any([lifetime, operation.signal]),
                  );
                  if (!session) return false;
                  const signal = AbortSignal.any([lifetime, operation.signal, session.signal]);
                  const check = () => {
                    signal.throwIfAborted();
                    operation.assertCurrent();
                    session.assertCurrent();
                    if (generation !== ownerDeliveryGeneration || isQuitting())
                      throw new Error("This live editing session ended.");
                  };
                  const documents = withoutServerPauses(
                    workspaceId,
                    readyOwnerDeliveryDocuments(await session.documents(signal), workspaceId),
                  );
                  check();
                  return await withoutOwnerRooms(workspaceId, objectIds, () =>
                    catchUpOwnerDocuments(
                      documents,
                      objectIds,
                      async (document) =>
                        (await ownerEngine.runIfReady(operation.workspace, async (outbox) => {
                          const assertCurrent = () => {
                            check();
                            outbox.assertCurrent();
                          };
                          assertCurrent();
                          const result = await outbox.deliver({
                            document,
                            config: { ...profile, relayUrl: session.relayUrl, documents },
                            signal,
                            bearer: session.bearer,
                            accountId: session.accountId,
                            assertCurrent,
                            observedOnly: true,
                          });
                          if (quarantinesMayChange(workspaceId, document.binding.objectId, result))
                            await readQuarantinesAfterPass(workspaceId, outbox);
                          if (result === "acknowledged" || result === "frozen")
                            dependencies.notifyOwnerDraftsChanged?.(workspaceId);
                          return result;
                        })) ?? "retry",
                      check,
                    ),
                  );
                });
              } finally {
                activeOwnerWorkspace = undefined;
              }
            },
          });
          return;
        }
        if (
          generation !== ownerDeliveryGeneration ||
          isQuitting() ||
          !ownerDeliveryConfig ||
          !ownerDeliveryModule
        )
          return;
        const config = ownerDeliveryConfig;
        ownerDelivery = ownerDeliveryModule.startDesktopOwnerDelivery({
          config,
          onError: (error) => console.error("[desktop] owner delivery failed:", error),
          runPass: async (document, lifetime) => {
            const credentials = dependencies.ownerDeliveryCredentials?.();
            const workspace = dependencies.findWorkspace(document.binding.workspaceId);
            if (
              !credentials ||
              !relayUrlsMatch(credentials.relayUrl, config.relayUrl) ||
              !workspace ||
              workspace.pausedRemote
            )
              return "retry";
            if (!workspaceAuthorities.withOperation)
              throw new Error("This build is missing a dependency required for live editing.");
            return workspaceAuthorities.withOperation(document.binding.workspaceId, (operation) =>
              ownerEngine.run(operation.workspace, async (outbox) => {
                const signal = AbortSignal.any([lifetime, operation.signal, credentials.signal]);
                const assertCurrent = () => {
                  signal.throwIfAborted();
                  operation.assertCurrent();
                  outbox.assertCurrent();
                  if (generation !== ownerDeliveryGeneration || isQuitting())
                    throw new Error("This live editing session ended.");
                };
                assertCurrent();
                const result = await outbox.deliver({
                  document,
                  config,
                  signal,
                  bearer: credentials.bearer,
                  accountId: credentials.accountId,
                  assertCurrent,
                  onEnrolled: async () => {
                    await readQuarantinesAfterPass(document.binding.workspaceId, outbox);
                  },
                });
                assertCurrent();
                if (
                  quarantinesMayChange(
                    document.binding.workspaceId,
                    document.binding.objectId,
                    result,
                  )
                )
                  await readQuarantinesAfterPass(document.binding.workspaceId, outbox);
                if (result === "acknowledged" || result === "frozen") {
                  notifyRenderer({ workspaceId: document.binding.workspaceId });
                  dependencies.notifyOwnerDraftsChanged?.(document.binding.workspaceId);
                }
                return result;
              }),
            );
          },
        });
      })
      .catch((error) => console.error("[desktop] owner delivery startup failed:", error));
  }
  const ownerUsesWorkspace = (workspaceId: string) =>
    activeOwnerWorkspace === workspaceId ||
    (serverOwnerConfig !== undefined &&
      dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId) === true) ||
    ownerDeliveryConfig?.documents.some(
      (document) => document.binding.workspaceId === workspaceId,
    ) === true;
  function retryOwnerDelivery(workspaceId: string): void {
    if (dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId))
      ownerDelivery?.retry?.(workspaceId);
  }
  /** A Stop's release, recorded until the file holds any refused edits it took. */
  async function releaseStop(
    workspace: RegistryEntry,
    binding: LiveObjectBinding,
    acceptedCursor: number,
  ) {
    // Signed out, the release still runs, and waits if the file is behind.
    const lifetime = new AbortController();
    try {
      const session = await dependencies.serverOwnerDelivery?.connect(workspace, lifetime.signal);
      return await ownerEngine.run(workspace, (outbox) =>
        releaseOwnerLiveStop(
          workspace.workspaceId,
          outbox,
          binding,
          acceptedCursor,
          session?.signal,
          session ? (after, signal) => session.journal(binding, after, signal) : undefined,
        ),
      );
    } finally {
      lifetime.abort();
    }
  }
  const clearStopFailure = (workspaceId: string, objectId: string) => {
    if (ownerStopFailures.get(workspaceId)?.delete(objectId)) notifyRenderer({ workspaceId });
  };
  /** One step of a Stop, or a Resume ("clear"), from the window or an agent. */
  const ownerLiveStop: OwnerLiveDocumentActionDependencies<RegistryEntry>["ownerLiveStop"] = async (
    workspace,
    action,
    _path,
    binding,
    acceptedCursor,
  ) => {
    let result: OwnerLiveStop | undefined;
    try {
      result = await ownerEngine.run(workspace, async ({ client, handle }) => {
        const request = { id: 0, workspace: handle, deadlineMs: 30_000 };
        if (action === "request") {
          if (!binding || "lineageClaimId" in binding)
            throw new TypeError("A Stop request names its document.");
          return client.ownerYDocStopRequest(request, binding);
        }
        if (action === "retired") await client.ownerYDocStopRetired(request, binding!);
        if (action === "clear") {
          if (!binding || "lineageClaimId" in binding)
            throw new TypeError("A Resume names its document.");
          // A release still owed to the file keeps its record and recovery package: resuming
          // does not write the file, and the engine no longer holds that release, so only Save
          // recovery copy remains, and the next Stop is an ordinary one. The engine names the
          // Stop it cleared, even a finished one.
          const cleared = (await client.ownerYDocStopClear(request, binding))?.binding;
          if (cleared)
            await dependencies.ownerLiveReleases.endRetry(
              workspace.workspaceId,
              cleared.objectId,
              cleared,
            );
        }
        return undefined;
      });
      if (action === "release" && binding && "lineageClaimId" in binding)
        result = await releaseStop(workspace, binding, acceptedCursor!);
    } finally {
      // Each step of a Stop, failed or not, and a Resume change which refused
      // queues remain and how: a requested Stop shows as waiting at once.
      await refreshOwnerLiveQuarantines(workspace).catch((error) =>
        console.error("[desktop] owner live quarantine read failed:", error),
      );
    }
    if ((result?.state === "released" && !result.retirementOwed) || action === "retired")
      clearStopFailure(workspace.workspaceId, result?.document.objectId ?? binding!.objectId);
    else if (action === "clear") clearStopFailure(workspace.workspaceId, binding!.objectId);
    retryOwnerDelivery(workspace.workspaceId);
    return result;
  };

  const delivery = {
    async prepare(env: NodeJS.ProcessEnv, ownerHostConfigured: boolean) {
      if (env.DOHC_DESKTOP_OWNER_DELIVERY_CONFIG) {
        if (!dependencies.ownerDeliveryCredentials || !workspaceAuthorities.withOperation)
          throw new Error("This build is missing a dependency required for live editing.");
        ownerDeliveryModule = await import("./desktopOwnerDelivery");
        ownerDeliveryConfig = ownerDeliveryModule.readDesktopOwnerDeliveryConfig(
          env.DOHC_DESKTOP_OWNER_DELIVERY_CONFIG,
        );
      }
      if (!ownerHostConfigured && !ownerDeliveryConfig && dependencies.serverOwnerDelivery) {
        if (!workspaceAuthorities.withOperation)
          throw new Error("This build is missing a dependency required for live editing.");
        try {
          serverOwnerConfig = await dependencies.serverOwnerDelivery.prepare();
          serverOwnerUnavailable = false;
        } catch (error) {
          serverOwnerConfig = undefined;
          serverOwnerUnavailable = true;
          console.error("[desktop] owner live setup unavailable:", error);
        }
      }
      const peerIngress = ownerDeliveryConfig && {
        configPath: ownerDeliveryConfig.nativeConfigPath,
        client: ownerDeliveryConfig.nativeClient,
      };
      return (
        peerIngress ??
        (serverOwnerConfig && {
          configPath: serverOwnerConfig.nativeConfigPath,
          client: serverOwnerConfig.nativeClient,
        })
      );
    },
    start: startOwnerDelivery,
    stop: stopOwnerDelivery,
    usesWorkspace: ownerUsesWorkspace,
    workspaceOpened(workspace: EngineWorkspace): void {
      if (workspace.shareMount === true) return;
      dependencies.notifyOwnerDraftsChanged?.(workspace.workspaceId);
      // Refused edits wait in the engine's queues across restarts, so each open reads them again.
      void Promise.resolve()
        .then(() => refreshOwnerLiveQuarantines(workspace))
        .catch((error) => console.error("[desktop] owner live quarantine read failed:", error));
    },
    /** The move guard's view of which pages are live. Undefined until a complete list arrives. */
    liveDocumentPaths(workspaceId: string): readonly LiveDocumentPath[] | undefined {
      return liveDocumentPaths.get(workspaceId);
    },
    /** True only when an owner sync answered for every listed page, or this device is not bound to it. */
    ownerCatchUp(
      workspaceId: string,
      objectIds: readonly string[],
      signal: AbortSignal,
    ): Promise<boolean> {
      return ownerDelivery?.catchUp?.(workspaceId, objectIds, signal) ?? Promise.resolve(false);
    },
    /** Resolves once an owner pass that started after this call ends, so a note the server retired is released here. */
    ownerPassed(workspaceId: string, signal: AbortSignal): Promise<void> {
      return ownerDelivery?.passed?.(workspaceId, signal) ?? Promise.resolve();
    },
    retryOwnerDelivery,
    /** The owner's edit of a shared note reached its queue for the server: its room sends it now. */
    ownerEditLanded(workspaceId: string): void {
      const edits = ownerEditsOf(workspaceId);
      edits.count += 1;
      for (const wake of [...edits.waiters]) wake();
    },
    /**
     * The owner opened `path`, which this computer holds an owner binding for,
     * in an editor here. A pass asks the server to host it unless a list read
     * after the open names it live or starting, and a refusal before is no
     * longer an answer. A pass starts now unless the last list named it live
     * or starting; then the next pass reads the list that decides.
     */
    ownerOpenedLiveDocument(workspaceId: string, path: string): void {
      if (!dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId)) return;
      ownerOpenRefused.get(workspaceId)?.delete(path);
      let opened = ownerOpened.get(workspaceId);
      if (!opened) ownerOpened.set(workspaceId, (opened = new Map()));
      opened.delete(path);
      opened.set(path, ++ownerOpenClock);
      // Only the latest opens wait; an editor opens one document at a time.
      for (const oldest of opened.keys()) {
        if (opened.size <= 64) break;
        opened.delete(oldest);
      }
      if (!hostedOwnerPaths.get(workspaceId)?.has(path)) ownerDelivery?.retry?.(workspaceId);
    },
    ownerLivePauses(workspaceId: string): OwnerLivePause[] {
      return dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId)
        ? (ownerLivePauses.get(workspaceId) ?? [])
        : [];
    },
    /**
     * Ends the server's pause of the note at `path`, once its copy is written,
     * so the server takes edits again. Resume then clears this computer's
     * paused Stop as it clears any other. Returns the pause's cause, or null
     * when the note is not paused.
     */
    async resumeOwnerLivePause(
      workspace: EngineWorkspace,
      path: string,
    ): Promise<OwnerLivePause["cause"] | null> {
      const pause = ownerLivePauses.get(workspace.workspaceId)?.find((row) => row.path === path);
      if (!pause) return null;
      ownerLivePauseResumes.set(
        workspace.workspaceId,
        (ownerLivePauseResumes.get(workspace.workspaceId) ?? 0) + 1,
      );
      await withServerSession(workspace.workspaceId, (session, signal) =>
        session.resumeLivePause(pause.pauseId, signal),
      );
      // Again once it is done, for a pass that read the pauses while it ran.
      ownerLivePauseResumes.set(
        workspace.workspaceId,
        (ownerLivePauseResumes.get(workspace.workspaceId) ?? 0) + 1,
      );
      ownerLivePauses.set(
        workspace.workspaceId,
        (ownerLivePauses.get(workspace.workspaceId) ?? []).filter(
          (row) => row.pauseId !== pause.pauseId,
        ),
      );
      notifyRenderer({ workspaceId: workspace.workspaceId });
      return pause.cause;
    },
    // A document's queue on this computer speaks for it before any the server
    // keeps. A record that can only be saved leaves the server's row its own.
    ownerLiveQuarantines(workspaceId: string): OwnerLiveQuarantine[] {
      const local: OwnerLiveQuarantine[] = (ownerQuarantines.get(workspaceId) ?? []).map((row) => ({
        objectId: row.objectId,
        path: row.path,
        reason: row.reason,
        storedOn: "this-computer",
        incident: quarantineIncident(row),
        recovery: row.recovery,
        ...(row.saveOnly ? { saveOnly: true } : {}),
      }));
      return [
        ...local,
        ...serverQuarantinesOf(workspaceId)
          .filter(
            (row) =>
              !local.some(
                (kept) =>
                  kept.objectId === row.objectId &&
                  kept.recovery !== "cannot-write" &&
                  !kept.saveOnly,
              ),
          )
          .map((row): OwnerLiveQuarantine => ({
            objectId: row.objectId,
            path: row.path,
            reason: row.reason,
            storedOn: "server",
            incident: serverIncident(row),
            recovery: row.recovery,
            ...(row.earlier ? { earlier: true } : {}),
          })),
      ];
    },
    /** Grants the refused head one more attempt, if the owner saw this incident. */
    async retryOwnerLiveQuarantine(
      workspace: EngineWorkspace,
      objectId: string,
      incident: string,
    ): Promise<void> {
      if (incident.startsWith("server:")) {
        const row = serverQuarantinesOf(workspace.workspaceId).find(
          (candidate) => candidate.objectId === objectId && serverIncident(candidate) === incident,
        );
        if (!row || row.recovery === "retrying")
          throw new Error("This document changed. Check where it stands now, then try again.");
        if (row.earlier) throw new ServerKeptEditsConflict(true);
        await serverKeptEditsAction(workspace.workspaceId, row, () =>
          withServerSession(workspace.workspaceId, (session, signal) =>
            session.keptEdits(
              { action: "retry", outboxId: row.outboxId, generation: row.generation },
              signal,
            ),
          ),
        );
        setServerQuarantines(
          workspace.workspaceId,
          serverQuarantinesOf(workspace.workspaceId).map((candidate): ServerKeptEdits =>
            candidate === row ? { ...row, recovery: "retrying" } : candidate,
          ),
        );
        ownerDelivery?.retry?.(workspace.workspaceId);
        return;
      }
      // Try again for a queue whose head the engine refused to read reads it
      // again, and fails with the engine's refusal while it still refuses.
      if (incident.startsWith("unreadable:")) {
        await ownerEngine.run(workspace, (outbox) =>
          readOwnerQuarantinesInto(
            workspace.workspaceId,
            outbox,
            (queue) => queue.objectId === objectId,
          ),
        );
        return;
      }
      await ownerEngine.run(workspace, async (outbox) => {
        // Read again, so a Try again never names a queue that already changed.
        const row = (await readOwnerQuarantinesInto(workspace.workspaceId, outbox)).find(
          (candidate) =>
            candidate.objectId === objectId && quarantineIncident(candidate) === incident,
        );
        if (row?.saveOnly)
          throw new Error(
            "These edits were kept after a restore and cannot be sent again. Save a recovery copy using this path and incident.",
          );
        if (!row || row.outboxId === null || row.recovery !== "paused") {
          throw new Error("This document changed. Check where it stands now, then try again.");
        }
        const outboxId = row.outboxId;
        await outbox.retryQuarantine({ ...row, outboxId });
        ownerQuarantineAttempts.set(outboxId, (ownerQuarantineAttempts.get(outboxId) ?? 0) + 1);
        // The grant leaves the queue's size as it was, so its head is read again.
        ownerQuarantineHeads.get(workspace.workspaceId)?.delete(outboxId);
        // The attempt is granted; a failed read must not report it as refused.
        await readQuarantinesAfterPass(workspace.workspaceId, outbox);
      });
      ownerDelivery?.retry?.(workspace.workspaceId);
    },
    /** The records of Stops that took refused edits but could not write the file, read from their own file. */
    unwrittenOwnerLiveReleases(workspaceId: string) {
      return dependencies.ownerLiveReleases.list(workspaceId);
    },
    /**
     * Try again for a Stop whose release took refused edits but could not
     * write the file: settles that release again and never starts a release.
     * The record names that release by the snapshot of its edits, so an older
     * Stop under the same binding, restored from an earlier engine state, does
     * not answer for it. When the engine no longer holds that release, nothing
     * shows the file has the edits: the record and its package stay, offering
     * only Save recovery copy. A release that never committed leaves its Stop
     * requested: Try again keeps the record's, and answers "requested" so the
     * Stop goes on as an ordinary one with the same edits.
     */
    async retryOwnerLiveRelease(
      workspace: EngineWorkspace,
      objectId: string,
    ): Promise<OwnerLiveStop | "requested" | undefined> {
      return ownerEngine.run(workspace, async (outbox) => {
        const { client, handle } = outbox;
        const releases = dependencies.ownerLiveReleases;
        const record = (await releases.list(workspace.workspaceId)).find(
          (row) => row.objectId === objectId && row.retry,
        );
        const { binding, snapshot } = record ?? {};
        if (!binding || !snapshot)
          throw new Error("This document changed. Check where it stands now, then try again.");
        try {
          const released = await client.ownerYDocRelease(
            { id: 0, workspace: handle, deadlineMs: 30_000 },
            binding,
            dependencies.localPersonId(),
            { keptSnapshot: snapshot },
          );
          if (released.materialized === true)
            await releases.written(workspace.workspaceId, objectId, {
              binding,
              snapshot: released.keptSnapshot ?? null,
            });
          if (released.keptSnapshot === snapshot) return released;
          // The engine holds another release under this binding, which says nothing about this record's edits.
          await releases.endRetry(workspace.workspaceId, objectId, binding);
          return undefined;
        } catch (error) {
          if (!(error instanceof EngineRequestError && error.message === "owner-stop-conflict"))
            throw error;
          const stops = await client.ownerYDocStopList({
            id: 0,
            workspace: handle,
            deadlineMs: 30_000,
          });
          if (
            stops.some((stop) => stop.state === "requested" && sameBinding(stop.binding, binding))
          )
            return "requested";
          await releases.endRetry(workspace.workspaceId, objectId, binding);
          return undefined;
        } finally {
          await readQuarantinesAfterPass(workspace.workspaceId, outbox);
        }
      });
    },
    /**
     * Save recovery copy: writes a document's kept edits next to its file, as
     * a lossless package and, when they rebuild the document, a readable copy.
     * The queue stays. It works while live editing is stopped, after a Stop
     * took the edits but could not write the file, and for any size. Saving a
     * Stop's stored package ends its record: the workspace now holds the edits.
     * An incident saves exactly the row that shows it.
     */
    async saveOwnerLiveRecoveryCopy(
      workspace: EngineWorkspace,
      path: string,
      incident?: string,
    ): Promise<LiveRecoveryFiles & { keptEdits: "kept" | "copied" | "ended" }> {
      const recovery = await import("./ownerLiveRecoveryCopy");
      const releases = dependencies.ownerLiveReleases;
      const records = await releases.list(workspace.workspaceId);
      const changed = () =>
        new Error("This document changed. Check where it stands now, then try again.");
      const named =
        incident === undefined
          ? undefined
          : incident.startsWith("server:")
            ? "server"
            : incident.startsWith("release:")
              ? "record"
              : "queue";
      const read: { record?: UnwrittenRelease; queued?: LiveRecoveryPackage } =
        named === "server"
          ? {}
          : await ownerEngine.run(workspace, async (outbox) => {
              if (named === "record") {
                const record = records.find(
                  (candidate) => candidate.path === path && releaseIncident(candidate) === incident,
                );
                if (!record) throw changed();
                return { record };
              }
              // A queue at this path whose head the engine refuses to read fails the save with that refusal.
              const row = (
                await outbox.readQuarantines({
                  strict: (queue) => queue.currentPath === path,
                })
              ).find(
                (candidate) =>
                  candidate.path === path &&
                  candidate.outboxId !== null &&
                  (named === undefined || quarantineIncident(candidate) === incident),
              );
              if (named === "queue" && !row) throw changed();
              // Without a row, a record goes first, unless its package holds exactly this queue's edits, which the queue still holds.
              const record = named
                ? undefined
                : (records.find((candidate) => candidate.path === path) ??
                  records.find((candidate) => candidate.objectId === row?.objectId));
              if (
                record &&
                (!row?.outboxId ||
                  !record.retry ||
                  record.objectId !== row.objectId ||
                  record.headDeliveryId !== row.headDeliveryId)
              )
                return { record };
              if (!row?.outboxId) return {};
              const queue = await outbox.readQueue(row);
              if (
                record &&
                !sameRelease(record, {
                  binding: row.binding,
                  headDeliveryId: row.headDeliveryId,
                  snapshot: recoverySnapshot(queue),
                })
              )
                return { record };
              return {
                queued: recovery.liveRecoveryPackage(queue, {
                  path: row.path,
                  reason: row.reason,
                  storedOn: "this-computer",
                }),
              };
            });
      const writes = {
        create: (relative: string, text: string) =>
          createDurableFile(workspace.rootPath, relative, text),
        keep: recovery.keepOnThisComputer(workspace),
        exists: recovery.existsInWorkspace(workspace),
      };
      // Edits the server keeps: read them whole, one bounded page at a time,
      // write them here, then tell the server a durable copy of this refusal
      // exists, so it may let the document go. Until it hears, it keeps them.
      const held =
        read.queued || read.record
          ? undefined
          : serverQuarantinesOf(workspace.workspaceId).find(
              (row) =>
                row.path === path && (named === undefined || serverIncident(row) === incident),
            );
      if (named === "server" && !held) throw changed();
      if (held) {
        const queue = await serverKeptEditsAction(workspace.workspaceId, held, () =>
          withServerSession(workspace.workspaceId, (session, signal) =>
            readServerKeptEditsQueue(held, (cursor) =>
              session.keptEdits(
                {
                  action: "page",
                  outboxId: held.outboxId,
                  generation: held.generation,
                  ...(cursor === undefined ? {} : { cursor }),
                },
                signal,
              ),
            ),
          ),
        );
        const files = await recovery.saveLiveRecoveryCopy(
          recovery.liveRecoveryPackage(queue, {
            path: held.path,
            reason: held.reason,
            storedOn: "server",
          }),
          writes,
          dependencies.documentProjection,
        );
        try {
          // The checkpoint this copy holds: a later accepted edit makes the server ask for another.
          await serverKeptEditsAction(workspace.workspaceId, held, () =>
            withServerSession(workspace.workspaceId, (session, signal) =>
              session.keptEdits(
                {
                  action: "copied",
                  outboxId: held.outboxId,
                  generation: held.generation,
                  checkpointDigest: queue.checkpointDigest,
                },
                signal,
              ),
            ),
          );
          setServerQuarantines(
            workspace.workspaceId,
            serverQuarantinesOf(workspace.workspaceId).map((row): ServerKeptEdits =>
              row.generation === held.generation ? { ...row, recovery: "copied" } : row,
            ),
          );
        } catch (error) {
          // The copy is written. The server keeps the edits until a later save confirms one.
          console.error("[desktop] the server did not record the recovery copy:", error);
          return { ...files, keptEdits: "kept" };
        }
        return { ...files, keptEdits: "copied" };
      }
      if (read.queued)
        return {
          ...(await recovery.saveLiveRecoveryCopy(
            read.queued,
            writes,
            dependencies.documentProjection,
          )),
          keptEdits: "kept",
        };
      const record = read.record;
      if (!record)
        throw new Error("dohc has no kept edits for this file now, so there is nothing to save.");
      // Ends the record it saved, never a later one that replaced it.
      const end = async () => {
        await releases.remove(workspace.workspaceId, record.objectId, record);
        await refreshOwnerLiveQuarantines(workspace).catch((error) =>
          console.error("[desktop] owner live quarantine read failed:", error),
        );
      };
      const text = await releases.recovery(workspace.workspaceId, record.objectId);
      if (text === null) {
        // Nothing is left to protect, and the notice would block every later Stop.
        await end();
        throw new Error(
          `The kept edits dohc stored for ${record.path} are missing from this computer, so dohc removed their notice.`,
        );
      }
      const files = await recovery.saveLiveRecoveryCopy(
        recovery.parseLiveRecoveryPackage(text),
        writes,
        dependencies.documentProjection,
      );
      // A package without a readable copy means these edits can't become one,
      // so Try again would fail the same way. A copy that couldn't be written
      // throws instead, and the record stays.
      await end();
      return { ...files, keptEdits: "ended" };
    },
    /** The engine refused an edit to `path` because its queue for the server takes no more. A refused queue has its own notice. */
    noteOwnerLiveEditsPaused(workspaceId: string, path: string): void {
      // A full queue is not one its room waits at, so the room sends before it counts as idle again.
      for (const room of ownerRooms.get(workspaceId)?.values() ?? [])
        if (room.binding.currentPath === path) room.wake?.();
      const paused = pausedOwnerDocuments.get(workspaceId) ?? new Set<string>();
      if (
        !dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId) ||
        paused.has(path) ||
        refusedPaths(workspaceId).has(path)
      )
        return;
      pausedOwnerDocuments.set(workspaceId, paused.add(path));
      const current = ownerDeliveryReason.get(workspaceId);
      const reason =
        current === undefined || current === "live-history-held" ? "unsent-edits-limit" : current;
      if (
        ownerDeliveryStatus.get(workspaceId) === "retrying" &&
        ownerDeliveryReason.get(workspaceId) === reason
      )
        dependencies.notifyOwnerDeliveryChanged?.(workspaceId);
      else setOwnerDeliveryStatus(workspaceId, "retrying", reason);
    },
    ownerLiveStop,
    /** This computer's Stops, as the engine holds them. */
    async listOwnerLiveStops(workspace: EngineWorkspace): Promise<OwnerLiveStop[]> {
      const stops = await ownerEngine.runIfReady(workspace, ({ client, handle }) =>
        client.ownerYDocStopList({ id: 0, workspace: handle, deadlineMs: 30_000 }),
      );
      if (!stops) throw new Error("dohc could not read live editing. Restart dohc and try again.");
      return stops;
    },
  };
  return {
    ...delivery,
    /** The owner live fields of the workspace's status. */
    status(workspaceId: string) {
      const served = dependencies.serverOwnerDelivery?.workspaceIds().includes(workspaceId);
      return {
        ownerLiveDelivery: served
          ? serverOwnerUnavailable
            ? "retrying"
            : ownerDeliveryStatus.get(workspaceId)
          : undefined,
        ownerLiveDeliveryReason: served
          ? serverOwnerUnavailable
            ? "restart-required"
            : ownerDeliveryReason.get(workspaceId)
          : undefined,
        ownerLivePausedPaths: [...(pausedOwnerDocuments.get(workspaceId) ?? [])],
        ownerLiveStopFailures: [...(ownerStopFailures.get(workspaceId)?.values() ?? [])],
        ownerLivePauses: delivery.ownerLivePauses(workspaceId),
        ownerLiveQuarantines: delivery.ownerLiveQuarantines(workspaceId),
        hasOwnerLiveRefusals: dependencies.serverOwnerDelivery?.hasRefusals(workspaceId),
      };
    },
  };
}
