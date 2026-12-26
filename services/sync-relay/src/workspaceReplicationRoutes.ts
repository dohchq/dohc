import { jsonResponse } from "@dohc/service-http";
import type { SignedInActor } from "@dohc/workspace-auth/session";
import { FILE_PARTS_HEADER } from "@dohc/workspace-contracts/relay-values";
import { decodeWorkReferenceMapping } from "@dohc/workspace-engine-client/daemon";
import {
  DiscussionActivityCapacityError,
  ownerLogWaitGroup,
  type DiscussionActivityHub,
} from "./discussionActivity";
import { badRequest, notFound, RelayError, relayError } from "./errors";
import { liveEditors } from "./liveEditors";
import { LiveRoomUnsavedError, type LiveRooms } from "./liveRoom";
import { observeRelayWrites } from "./relayWriteChanges";
import type { AccountFileWriteLiveHost } from "./accountFileWrites";
import { stopAndRetireLiveNote } from "./serviceHostEnrollmentRoutes";
import { ServiceHostRetirementConflict } from "./storage/serviceHostEnrollment";
import { readsFileParts } from "./workspaceBlobRoutes";
import {
  accountDisplayName,
  chatMentionBodies,
  type RefreshMentionAccountNames,
} from "./accountDisplayName";
import { cacheLogAuthorNames } from "./logAuthorNameCache";
import type { OwnerListener, OwnerListeners } from "./ownerListeners";
import {
  assertChatAuthorship,
  assertClientLogProvenance,
  parseAuthenticatedLogOps,
  type LogAuthorNameLookup,
} from "./relayLogInputs";
import {
  parseCursor,
  parseLimit,
  parseString,
  parseWorkspaceId,
  readJsonObject,
} from "./requestInputs";
import type {
  EnforceWorkspaceIdentityResult,
  SyncRelayLogInput,
  SyncRelayLogRow,
  SyncRelayStorage,
} from "./storage";
import { readRefusal } from "./storage/relayAdmission";
import {
  MAX_DISCUSSION_ACTIVITY_HOLD_MS,
  MAX_HELD_READ_KNOWN_ROWS,
  MAX_OPS_PER_REQUEST,
  MAX_ORIGIN_ID_CHARS,
  MAX_PAGE_UPDATE_BYTES,
  MAX_PAGE_UPDATES_BYTES,
} from "./wireLimits";

export type WorkspaceReplicationRoute =
  | { route: "bootstrap"; workspaceId: string }
  | { route: "epoch"; workspaceId: string }
  // `serviceHost` marks the service host's own feed, the only writer of its reserved origins.
  | { route: "log"; workspaceId: string; serviceHost?: HostedAdmission }
  | { route: "log-coordinate"; workspaceId: string; originId: string; originSeq: number };

/**
 * The service host's per-row decisions. A refused op becomes a relay-written
 * refusal at its coordinate, and the batch continues.
 */
export interface HostedAdmission {
  /** Before preparation: answers retried refusals, and refuses what the current scope already rules out. */
  screen(originId: string, ops: SyncRelayLogInput[]): Promise<void>;
  /** Under the append's writer, for the ops at coordinates the log does not hold yet. */
  admit(ops: SyncRelayLogInput[]): void;
  /** Under the same writer, after settlement and application confirmation, for those ops. */
  confirm(ops: SyncRelayLogInput[]): void;
}

const MAX_IDENTITY_BYTES = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROTATION_DRAIN_WAIT_MS = 10_000;
const ROTATION_DRAIN_REFUSAL_CODES = new Set([
  "conflict",
  "edits-pending",
  "host-diverged",
  "host-moved",
  "host-no-edit-grant",
  "host-not-loaded",
  "host-paused",
  "host-start-failed",
  "restore-in-progress",
]);
const STOP_LIVE_FIRST_MSG =
  "Stop live editing on every note in this workspace first. The workspace identity did not change.";
const PAUSED_COPIES_MSG =
  "Write the paused note's recovery copy on your desktop before changing the workspace identity.";

export interface WorkspaceRotationLiveDrain {
  readonly liveHost?: () => AccountFileWriteLiveHost | undefined;
  readonly liveRooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
  readonly liveSockets?: () => { stopWorkspace(workspaceId: string): void } | undefined;
}

export function createWorkspaceReplicationRoutes(
  storage: Pick<
    SyncRelayStorage,
    | "workspaces"
    | "claimWorkspaceIdentity"
    | "getWorkspaceBootstrap"
    | "inspectWorkspaceIdentityRotation"
    | "rotateWorkspaceIdentity"
    | "listWorkspaceLiveEnrollmentsForDrain"
    | "workspaceHasLiveNote"
    | "workspaceHasUnwrittenLivePause"
    | "listWorkspaceLiveRoomObjectsForDrain"
    | "readServiceHostEnrollment"
    | "setServiceHostEnrollmentEnabled"
    | "appendLogBatch"
    | "prepareLogAppend"
    | "fetchLogPage"
    | "logHasMoreThan"
    | "fetchLogCoordinate"
    | "getWorkspaceIdentity"
    | "getBlobWithin"
    | "largeFiles"
    | "verifyWorkspaceIdentity"
    | "getEpochLogFloor"
    | "listWorkReferences"
    | "prepareWorkReferenceRegistration"
    | "deletedMessageCount"
  >,
  nowMs: () => number,
  discussionActivity: Pick<DiscussionActivityHub, "wait">,
  // Absent for service hosts, which are never told about the owner's computers.
  ownerListeners: OwnerListeners | undefined,
  lookupUserDisplayName?: LogAuthorNameLookup,
  refreshMentionAccountNames?: RefreshMentionAccountNames,
  onWorkspaceCreated?: () => void,
  // Whether this relay can host a published app's intake.
  intakes = false,
  liveDrain?: WorkspaceRotationLiveDrain,
) {
  const accountNames = lookupUserDisplayName && cacheLogAuthorNames(lookupUserDisplayName, nowMs);
  async function respondToWorkspaceRegistration(
    request: Request,
    actor: { userId: string },
  ): Promise<Response> {
    if (request.method === "POST") {
      const input = await readJsonObject(request);
      if (input.intake !== undefined) return registerIntake(input, actor);
      const workspaceId = parseWorkspaceId(input.workspaceId);
      // Parse before workspaces.claim mutates storage: a malformed partial
      // identity must not reserve a brand-new workspace row.
      const identity = parseOptionalWorkspaceIdentity(input);
      const result = storage.workspaces.claim({
        workspaceId,
        ownerUserId: actor.userId,
        createdAtMs: nowMs(),
      });
      if (result === "not-owner") throw notFound();
      if (result === "conflict") throw relayError("conflict", "workspace hosts a published intake");
      if (identity !== null) {
        assertWorkspaceIdentityResult(storage.claimWorkspaceIdentity({ workspaceId, ...identity }));
      }
      if (result === "created") onWorkspaceCreated?.();
      return jsonResponse({ ok: true, workspaceId, created: result === "created" });
    }

    throw relayError("method_not_allowed");
  }

  // An intake workspace hosts one published app's records and nothing else.
  // Its body has no workspaceId, so a relay without intakes refuses it.
  function registerIntake(input: Record<string, unknown>, actor: { userId: string }): Response {
    if (!intakes) throw notFound();
    const pin = input.intake;
    if (
      Object.keys(input).sort().join() !== "deploymentId,intake" ||
      typeof pin !== "object" ||
      pin === null ||
      Object.keys(pin).sort().join() !== "datasetId,revisionSha256"
    )
      throw badRequest(
        "an intake needs exactly deploymentId and intake.{datasetId,revisionSha256}",
      );
    const { datasetId, revisionSha256 } = pin as Record<string, unknown>;
    if (typeof input.deploymentId !== "string" || !UUID.test(input.deploymentId))
      throw badRequest("deploymentId must be a lowercase UUID");
    if (datasetId !== input.deploymentId)
      throw badRequest("intake.datasetId must equal deploymentId");
    if (typeof revisionSha256 !== "string" || !/^[0-9a-f]{64}$/.test(revisionSha256))
      throw badRequest("intake.revisionSha256 must be 64 lowercase hex characters");
    const workspaceId = parseWorkspaceId(input.deploymentId);
    const intake = { datasetId, revisionSha256 };
    const result = storage.workspaces.claim({
      workspaceId,
      ownerUserId: actor.userId,
      createdAtMs: nowMs(),
      intake,
    });
    if (result === "not-owner") throw notFound();
    if (result === "conflict") throw relayError("conflict", "workspace is already registered");
    if (result === "created") onWorkspaceCreated?.();
    return jsonResponse({ ok: true, workspaceId, created: result === "created", intake });
  }

  async function respondToWorkspaceReplication(
    request: Request,
    route: WorkspaceReplicationRoute,
    actor: Pick<SignedInActor, "userId" | "signIn">,
    guard: () => void = () => {},
    // Resolves the caller's session again, and rejects when it no longer
    // authenticates as `actor`. A held log read awaits it after every wait.
    // Without it, the read does not wait.
    reauthenticate?: () => Promise<void>,
    expectedDrainGeneration?: number,
  ): Promise<Response> {
    guard();
    // Checked beside each read of the log and each change to it, so an older engine
    // neither learns of a large file nor writes to a home that has one.
    const refuseOldReader = () => {
      if (!readsFileParts(request)) storage.largeFiles.refuseOldReader(route.workspaceId);
    };
    if (route.route === "bootstrap" && request.method === "GET") {
      const bootstrap = storage.getWorkspaceBootstrap(route.workspaceId);
      return jsonResponse({
        ok: true,
        hasContent: bootstrap.hasContent,
        replicationEpoch: bootstrap.identity?.replicationEpoch ?? null,
        streamIdentity: bootstrap.identity?.streamIdentity ?? null,
      });
    }
    if (route.route === "bootstrap") throw relayError("method_not_allowed");

    if (route.route === "epoch" && request.method === "POST") {
      const input = await readJsonObject(request);
      const replicationEpoch = parseWorkspaceIdentityValue(
        input.replicationEpoch,
        "replicationEpoch",
      );
      const streamIdentity = parseWorkspaceIdentityValue(input.streamIdentity, "streamIdentity");
      if (!storage.workspaces.isOwnedBy(route.workspaceId, actor.userId)) throw notFound();
      refuseOldReader();
      const editors = liveEditors(storage as SyncRelayStorage);
      const releaseRotation = editors.tryBeginWorkspaceRotation(route.workspaceId);
      if (!releaseRotation)
        throw relayError(
          "edits-pending",
          "A workspace identity change is already in progress. Wait a moment and try again.",
        );
      let releaseDrain: (() => void) | undefined;
      try {
        if (
          expectedDrainGeneration !== undefined &&
          editors.workspaceDrainGeneration(route.workspaceId) !== expectedDrainGeneration
        )
          throw relayError(
            "edits-pending",
            "Live editing stopped while this request was being authenticated. Pull the latest changes and try again.",
          );
        const inspection = storage.inspectWorkspaceIdentityRotation({
          workspaceId: route.workspaceId,
          ownerUserId: actor.userId,
          replicationEpoch,
          streamIdentity,
        });
        if (inspection === "not-owner") throw notFound();
        if (inspection === "unchanged")
          return jsonResponse({ ok: true, rotated: false, replicationEpoch, streamIdentity });
        if (inspection === "epoch-superseded") throw relayError("epoch_superseded");
        if (inspection === "paused-copies") throw relayError("edits-pending", PAUSED_COPIES_MSG);

        const host = liveDrain?.liveHost?.();
        const rooms = liveDrain?.liveRooms?.();
        const sockets = liveDrain?.liveSockets?.();
        const drained = inspection.status === "live-notes" && Boolean(host || rooms || sockets);

        if (drained) {
          releaseDrain = editors.beginWorkspaceDrain(route.workspaceId);
          await drainWorkspaceLiveNotesForRotation({
            storage,
            workspaceId: route.workspaceId,
            ownerUserId: actor.userId,
            host,
            rooms,
            sockets,
            nowMs,
            guard,
            reauthenticate,
            signal: request.signal,
          });
          guard();
          if (reauthenticate) await reauthenticate();
          guard();
        }

        refuseOldReader();
        const result = storage.rotateWorkspaceIdentity({
          workspaceId: route.workspaceId,
          ownerUserId: actor.userId,
          replicationEpoch,
          streamIdentity,
          rotatedAtMs: nowMs(),
          ...(drained
            ? {
                expectedPreviousIdentity: inspection.identity,
                expectedMaxRelaySeq: inspection.maxRelaySeq,
              }
            : {}),
        });
        if (result === "not-owner") throw notFound();
        if (result === "epoch-superseded") throw relayError("epoch_superseded");
        if (result === "edits-pending")
          throw relayError(
            "edits-pending",
            "Live editing stopped and saved pending edits to this workspace. Pull the latest changes and try again.",
          );
        if (result === "live-notes")
          throw relayError(
            "edits-pending",
            storage.workspaceHasUnwrittenLivePause(route.workspaceId)
              ? PAUSED_COPIES_MSG
              : STOP_LIVE_FIRST_MSG,
          );
        return jsonResponse({
          ok: true,
          rotated: result === "rotated",
          replicationEpoch,
          streamIdentity,
        });
      } finally {
        releaseDrain?.();
        releaseRotation();
      }
    }
    if (route.route === "epoch") throw relayError("method_not_allowed");

    if (route.route === "log" && request.method === "POST") {
      const input = await readJsonObject(request);
      const identity = parseOptionalWorkspaceIdentity(input);
      const originId = parseString(input.originId, "originId", MAX_ORIGIN_ID_CHARS);
      if (!Array.isArray(input.ops)) throw badRequest("ops must be an array");
      if (input.ops.length > MAX_OPS_PER_REQUEST) throw badRequest("too many ops");
      // Verified authorship, the trust boundary. Every chat op that
      // names an author must claim the authenticated pusher. The relay refuses
      // authorless messages and unknown chat ops. This check runs before
      // parseLogOp and appendLogBatch, so the relay rejects the full batch
      // before it writes any operation.
      assertChatAuthorship(input.ops, actor.userId);
      assertClientLogProvenance(originId, input.ops, {
        deferMomentRefusal: true,
        serviceHost: route.serviceHost !== undefined,
      });
      const ops = await parseAuthenticatedLogOps(input.ops, actor.userId, accountNames);
      // A message's Notices name its author by the relay's record of their account.
      if (accountNames && ops.some((op) => op.opKind === "chat.message.append"))
        await accountDisplayName(accountNames, actor.userId);
      const workReferences = input.workReferences === undefined ? [] : input.workReferences;
      if (
        !Array.isArray(workReferences) ||
        workReferences.length > 128 ||
        (route.serviceHost && workReferences.length)
      )
        throw notFound();
      if (workReferences.length && !storage.workspaces.isOwnedBy(route.workspaceId, actor.userId))
        throw notFound();
      let references;
      try {
        references = workReferences.map((row) => decodeWorkReferenceMapping(row));
      } catch {
        throw notFound();
      }
      await route.serviceHost?.screen(originId, ops);
      await storage.prepareLogAppend(
        { workspaceId: route.workspaceId, originId, ops },
        request.signal,
      );
      if (refreshMentionAccountNames) {
        const mentionBodies = chatMentionBodies(ops);
        if (mentionBodies.length > 0)
          await refreshMentionAccountNames(route.workspaceId, mentionBodies);
      }
      const datasetAccess = route.serviceHost
        ? undefined
        : await storage.prepareWorkReferenceRegistration({
            workspaceId: route.workspaceId,
            userId: actor.userId,
            references,
          });
      const result = storage.appendLogBatch({
        workspaceId: route.workspaceId,
        originId,
        ops,
        ...(route.serviceHost
          ? {}
          : {
              workReferences: {
                userId: actor.userId,
                references,
                datasetAccess,
                pendingLargeFiles:
                  input.pendingLargeFiles === true && !ops.length && readsFileParts(request),
              },
              fileParts: readsFileParts(request),
            }),
        ...(route.serviceHost
          ? { admit: route.serviceHost.admit, confirm: route.serviceHost.confirm }
          : {}),
        // Identity claim/verification rides the append's BEGIN IMMEDIATE
        // transaction. A gap/conflict/quota/blob failure later in append
        // rolls back a first-adopt claim together with the batch.
        guard: ({ enforceWorkspaceIdentity: enforceInAppend }) => {
          guard();
          enforceWorkspaceIdentity(storage, route.workspaceId, identity, enforceInAppend);
        },
      });
      const refusals = route.serviceHost
        ? ops.flatMap((op) => {
            const refusal = readRefusal(op);
            return refusal
              ? [
                  {
                    originId,
                    originSeq: op.originSeq,
                    opKind: refusal.opKind,
                    reason: refusal.reason,
                  },
                ]
              : [];
          })
        : [];
      return jsonResponse({
        ok: true,
        accepted: ops.length,
        inserted: result.inserted,
        skipped: result.skipped,
        currentMaxOriginSeq: result.currentMaxOriginSeq,
        ...(input.workReferences === undefined
          ? {}
          : { registeredReferences: result.registeredReferences ?? [] }),
        ...(result.settlementRefusals ? { settlementRefusals: result.settlementRefusals } : {}),
        ...(refusals.length ? { refusals } : {}),
      });
    }

    const filePartsAnswer: Record<string, string> = storage.largeFiles.accepted
      ? { [FILE_PARTS_HEADER]: "1" }
      : {};

    if (route.route === "log" && request.method === "GET") {
      const url = new URL(request.url);
      const identity = parseOptionalWorkspaceIdentityQuery(url.searchParams);
      const epochLogFloor = enforceWorkspaceIdentity(storage, route.workspaceId, identity);
      const requestedSince = parseCursor(url.searchParams.get("since"));
      const since = Math.max(requestedSince, epochLogFloor);
      const hold = url.searchParams.get("hold");
      if (hold !== null) {
        const holdMs = parseLogHold(hold);
        // `known` is the caller's own claim of how many rows past `since` it
        // appended. It only delays this caller's answer, never another
        // reader's, and an overstated claim hides at most rows this caller
        // has not pulled yet.
        const known = url.searchParams.get("known");
        return await waitForLogChange(request, route.workspaceId, actor.userId, {
          identity,
          requestedSince,
          since,
          ...(known === null ? {} : { known: parseHeldReadKnown(known) }),
          reportedWatched: url.searchParams.get("watched") === "1",
          // Only the owner's desktop app shows another computer's edits as they
          // arrive. An app that doesn't send `listen` uploads too often when it
          // is told of another computer, so it is neither told nor counted.
          ...(url.searchParams.get("listen") === "1" &&
          reauthenticate !== undefined &&
          actor.signIn?.clientKind === "desktop"
            ? {
                listener: {
                  workspaceId: route.workspaceId,
                  ownerId: actor.userId,
                  sessionId: actor.signIn.sessionId,
                },
              }
            : {}),
          ...(reauthenticate === undefined
            ? { holdMs: 0, reauthenticate: async () => {} }
            : { holdMs, reauthenticate }),
          guard,
          refuseOldReader,
          headers: filePartsAnswer,
        });
      }
      const limit = parseLimit(url.searchParams.get("limit"));
      // A delete rewrites the stored rows of a page held across the reference
      // read. A page read before a delete builds once more from the request's
      // cursors, and a second stale build answers busy. Each build serializes
      // its answer in the same turn as its last deletion check, so no delete
      // can commit between them.
      const buildAnswer = async (): Promise<Response | null> => {
        const mark = storage.deletedMessageCount(route.workspaceId);
        refuseOldReader();
        const page = storage.fetchLogPage({
          workspaceId: route.workspaceId,
          sinceRelaySeq: since,
          limit,
        });
        const mappings =
          url.searchParams.get("includeReferences") === "false"
            ? { references: [], nextAfter: null, hasMore: false }
            : await storage.listWorkReferences({
                workspaceId: route.workspaceId,
                reader: { kind: "user", userId: actor.userId },
                after: url.searchParams.get("referenceAfter") || undefined,
              });
        guard();
        if (storage.deletedMessageCount(route.workspaceId) !== mark) return null;
        const answer = {
          ok: true,
          ...(mappings.references.length || mappings.nextAfter
            ? {
                workReferences: mappings.references,
                nextReferenceAfter: mappings.nextAfter,
                referenceHasMore: mappings.hasMore,
              }
            : {}),
          ops:
            url.searchParams.get("updates") === "true"
              ? opsWithUpdates(route.workspaceId, page.rows)
              : page.rows.map(servedLogOp),
          // A hidden epoch floor is a read filter, not a served log row. An
          // empty response therefore cannot advance the caller's cursor: the
          // strict page contract requires nextCursor to equal the final
          // relaySeq, or the requested cursor when no row was served.
          nextCursor: page.rows.length === 0 ? requestedSince : page.nextCursor,
          hasMore: page.hasMore,
        };
        const response = jsonResponse(answer, 200, filePartsAnswer);
        return response;
      };
      const response = (await buildAnswer()) ?? (await buildAnswer());
      if (!response) throw relayError("server_busy");
      return response;
    }

    if (route.route === "log-coordinate" && request.method === "GET") {
      const url = new URL(request.url);
      const identity = parseOptionalWorkspaceIdentityQuery(url.searchParams);
      const epochLogFloor = enforceWorkspaceIdentity(storage, route.workspaceId, identity);
      refuseOldReader();
      const row = storage.fetchLogCoordinate({
        workspaceId: route.workspaceId,
        originId: route.originId,
        originSeq: route.originSeq,
      });
      const response = jsonResponse(logCoordinateAnswer(row, epochLogFloor));
      return response;
    }

    throw relayError("method_not_allowed");
  }

  /** The owner's rows, with the bytes of small typed updates, so that each needs no download of its own. */
  function opsWithUpdates(workspaceId: string, rows: SyncRelayLogRow[]) {
    let bytesLeft = MAX_PAGE_UPDATES_BYTES;
    return rows.map((row) => {
      const op = servedLogOp(row);
      if (op.opKind !== "ydoc.update" || bytesLeft === 0) return op;
      const { isBaseState, updateBlobSha256: sha256 } = op.payload as Record<string, unknown>;
      if (isBaseState !== false || typeof sha256 !== "string") return op;
      const maxBytes = Math.min(MAX_PAGE_UPDATE_BYTES, bytesLeft);
      const bytes = storage.getBlobWithin({ workspaceId, sha256, maxBytes })?.bytes;
      if (!bytes) return op;
      bytesLeft -= bytes.byteLength;
      return { ...op, update: Buffer.from(bytes).toString("base64") };
    });
  }

  async function waitForLogChange(
    request: Request,
    workspaceId: string,
    userId: string,
    input: {
      identity: OptionalWorkspaceIdentity | null;
      requestedSince: number;
      since: number;
      known?: number;
      holdMs: number;
      reportedWatched: boolean;
      listener?: OwnerListener;
      guard: () => void;
      refuseOldReader: () => void;
      headers: Record<string, string>;
      reauthenticate: () => Promise<void>;
    },
  ): Promise<Response> {
    input.refuseOldReader();
    let since = input.since;
    const known = () =>
      input.known === undefined || input.known > MAX_HELD_READ_KNOWN_ROWS
        ? undefined
        : since === input.requestedSince
          ? input.known
          : 0;
    const hasMore = () =>
      storage.logHasMoreThan({ workspaceId, sinceRelaySeq: since, count: known() ?? 0 });
    const { listener } = input;
    const watched = () =>
      listener !== undefined && ownerListeners?.anotherListens(listener) === true;
    const changed = () => hasMore() || watched() !== input.reportedWatched;
    const deadlineAtMs = Date.now() + input.holdMs;
    let parked = false;
    // A wake can leave nothing past `since`, for example a retried link
    // submission that appended nothing. The read then parks again until its
    // deadline, so it answers early only with a change.
    while (!changed() && !request.signal.aborted) {
      const holdMs = deadlineAtMs - Date.now();
      if (holdMs <= 0) break;
      try {
        await discussionActivity.wait(ownerLogWaitGroup(workspaceId), `owner:${userId}`, {
          holdMs,
          signal: request.signal,
          shouldPark: () => {
            // The read has a slot now, so this computer hears of changes at once.
            if (listener) ownerListeners?.listen(listener);
            parked = true;
            return !changed();
          },
        });
      } catch (error) {
        if (!(error instanceof DiscussionActivityCapacityError)) throw error;
        parked = false;
        break;
      }
      // The read was authenticated and authorized before it parked. Check
      // both again, and re-read the epoch floor, before it answers or parks
      // again: a session revoked during the wait learns nothing.
      await input.reauthenticate();
      input.guard();
      if (!storage.workspaces.isOwnedBy(workspaceId, userId)) throw notFound();
      input.refuseOldReader();
      since = Math.max(
        input.requestedSince,
        enforceWorkspaceIdentity(storage, workspaceId, input.identity),
      );
    }
    const more = hasMore();
    // A computer that gets new rows, or whose read waited, comes back for more.
    // One the relay had no room for stops counting once its time is up.
    if (listener && (parked || more) && !request.signal.aborted) ownerListeners?.refresh(listener);
    const answer = {
      ok: true,
      ops: [],
      nextCursor: input.requestedSince,
      hasMore: more,
      ...(known() === undefined ? {} : { known: known() }),
      ...(watched() ? { watched: true } : {}),
    };
    return jsonResponse(answer, 200, input.headers);
  }

  return { respondToWorkspaceRegistration, respondToWorkspaceReplication };
}

/** A log row as replication serves it: the stored payload, unchanged. */
export function servedLogOp(row: SyncRelayLogRow) {
  return {
    relaySeq: row.relaySeq,
    workspaceId: row.workspaceId,
    originId: row.originId,
    originSeq: row.originSeq,
    opKind: row.opKind,
    payload: JSON.parse(row.payloadJson) as unknown,
    recordedAtMs: row.recordedAtMs,
    ...(row.admittedAuthorSnapshot === undefined
      ? {}
      : { admittedAuthorSnapshot: row.admittedAuthorSnapshot }),
    ...(row.settlementAdmission === undefined
      ? {}
      : { settlementAdmission: row.settlementAdmission }),
  };
}

export function logCoordinateAnswer(row: SyncRelayLogRow | null, epochLogFloor: number) {
  if (!row) return { ok: true, status: "absent" };
  return {
    ok: true,
    status: row.relaySeq <= epochLogFloor ? "presentBelowEpochFloor" : "present",
    op: servedLogOp(row),
  };
}

export function parseLogHold(value: string): number {
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) {
    throw badRequest("hold must be a non-negative integer");
  }
  const hold = Number(value);
  if (!Number.isSafeInteger(hold) || hold > MAX_DISCUSSION_ACTIVITY_HOLD_MS) {
    throw badRequest(
      `hold must be a non-negative integer no greater than ${String(MAX_DISCUSSION_ACTIVITY_HOLD_MS)}`,
    );
  }
  return hold;
}

function parseHeldReadKnown(value: string): number {
  if (!/^(?:0|[1-9]\d*)$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw badRequest("known must be a non-negative integer");
  }
  return Number(value);
}

function parseWorkspaceIdentityValue(value: unknown, name: string): string {
  const parsed = parseString(value, name, MAX_IDENTITY_BYTES);
  if (Buffer.byteLength(parsed, "utf8") > MAX_IDENTITY_BYTES) {
    throw badRequest(`${name} is too long`);
  }
  return parsed;
}

interface OptionalWorkspaceIdentity {
  replicationEpoch: string;
  streamIdentity: string;
}

function parseOptionalWorkspaceIdentity(
  input: Record<string, unknown>,
): OptionalWorkspaceIdentity | null {
  return parseOptionalWorkspaceIdentityValues(input.replicationEpoch, input.streamIdentity);
}

export function parseOptionalWorkspaceIdentityQuery(
  searchParams: URLSearchParams,
): OptionalWorkspaceIdentity | null {
  return parseOptionalWorkspaceIdentityValues(
    searchParams.has("replicationEpoch") ? searchParams.get("replicationEpoch") : undefined,
    searchParams.has("streamIdentity") ? searchParams.get("streamIdentity") : undefined,
  );
}

function parseOptionalWorkspaceIdentityValues(
  replicationEpochValue: unknown,
  streamIdentityValue: unknown,
): OptionalWorkspaceIdentity | null {
  const hasReplicationEpoch = replicationEpochValue !== undefined;
  const hasStreamIdentity = streamIdentityValue !== undefined;
  if (!hasReplicationEpoch && !hasStreamIdentity) return null;
  if (hasReplicationEpoch !== hasStreamIdentity) {
    throw badRequest("replicationEpoch and streamIdentity must be supplied together");
  }
  return {
    replicationEpoch: parseWorkspaceIdentityValue(replicationEpochValue, "replicationEpoch"),
    streamIdentity: parseWorkspaceIdentityValue(streamIdentityValue, "streamIdentity"),
  };
}

export function enforceWorkspaceIdentity(
  storage: Pick<
    SyncRelayStorage,
    "getWorkspaceIdentity" | "verifyWorkspaceIdentity" | "getEpochLogFloor"
  >,
  workspaceId: string,
  identity: OptionalWorkspaceIdentity | null,
  claimInAppend?: (identity: OptionalWorkspaceIdentity | null) => EnforceWorkspaceIdentityResult,
): number {
  if (claimInAppend) {
    assertWorkspaceIdentityResult(claimInAppend(identity));
    return 0;
  }
  if (identity === null) {
    if (storage.getWorkspaceIdentity(workspaceId) !== null) {
      throw relayError("identity_required");
    }
    return 0;
  }
  // GET is strictly read-only. An unset workspace cannot first-adopt identity
  // through a pull; there is no coordinate to verify, so it is reported as
  // unrecognized without writing.
  assertWorkspaceIdentityResult(storage.verifyWorkspaceIdentity({ workspaceId, ...identity }));
  return storage.getEpochLogFloor(workspaceId);
}

function assertWorkspaceIdentityResult(result: EnforceWorkspaceIdentityResult): void {
  if (result === "epoch-superseded") throw relayError("epoch_superseded");
  if (result === "epoch-unknown") throw relayError("identity_not_recognized");
  if (result === "stream-mismatch") throw relayError("stream_identity_mismatch");
  if (result === "identity-required") throw relayError("identity_required");
}

function isWorkspaceDrained(
  storage: Pick<SyncRelayStorage, "workspaceHasLiveNote">,
  workspaceId: string,
): boolean {
  return (
    liveEditors(storage as SyncRelayStorage).liveObjects(workspaceId).size === 0 &&
    !storage.workspaceHasLiveNote(workspaceId)
  );
}

async function waitForWorkspaceDrain(
  storage: Pick<SyncRelayStorage, "workspaceHasLiveNote">,
  workspaceId: string,
  signal: AbortSignal,
): Promise<void> {
  if (isWorkspaceDrained(storage, workspaceId)) return;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const stop = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      unwatchWrites();
      unwatchEditors();
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => stop(() => reject(signal.reason));
    const check = () => {
      if (isWorkspaceDrained(storage, workspaceId)) stop(() => resolve());
    };
    const unwatchWrites = observeRelayWrites(storage as SyncRelayStorage, check);
    const unwatchEditors = liveEditors(storage as SyncRelayStorage).subscribe(check);
    const deadline = setTimeout(() => stop(() => resolve()), ROTATION_DRAIN_WAIT_MS);
    deadline.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else check();
  });
}

async function drainWorkspaceLiveNotesForRotation(input: {
  storage: Pick<
    SyncRelayStorage,
    | "workspaces"
    | "listWorkspaceLiveEnrollmentsForDrain"
    | "workspaceHasLiveNote"
    | "listWorkspaceLiveRoomObjectsForDrain"
    | "readServiceHostEnrollment"
    | "setServiceHostEnrollmentEnabled"
  >;
  workspaceId: string;
  ownerUserId: string;
  host?: AccountFileWriteLiveHost;
  rooms?: Pick<LiveRooms, "saveFirst">;
  sockets?: { stopWorkspace(workspaceId: string): void };
  nowMs: () => number;
  guard: () => void;
  reauthenticate?: () => Promise<void>;
  signal: AbortSignal;
}): Promise<void> {
  const {
    storage,
    workspaceId,
    ownerUserId,
    host,
    rooms,
    sockets,
    nowMs,
    guard,
    reauthenticate,
    signal,
  } = input;
  const editors = liveEditors(storage as SyncRelayStorage);
  const drainedObjects = new Set<string>();
  const enrollments = storage.listWorkspaceLiveEnrollmentsForDrain(workspaceId);
  try {
    for (const row of enrollments) {
      signal.throwIfAborted();
      if (reauthenticate) await reauthenticate();
      guard();
      if (row.retired) continue;
      if (!host) throw relayError("edits-pending", STOP_LIVE_FIRST_MSG);
      const stopped = await stopAndRetireLiveNote(
        { storage, host, rooms },
        {
          workspaceId,
          path: row.path,
          objectId: row.objectId,
          ownerUserId,
          retire: true,
          nowMs,
          guard,
          reauthenticate,
          signal,
        },
      );
      if (stopped === "waiting") throw relayError("edits-pending", STOP_LIVE_FIRST_MSG);
      drainedObjects.add(row.objectId);
    }
    if (rooms) {
      const remaining = new Set<string>();
      for (const objectId of storage.listWorkspaceLiveRoomObjectsForDrain(workspaceId))
        if (!drainedObjects.has(objectId)) remaining.add(objectId);
      for (const objectId of editors.liveObjects(workspaceId))
        if (!drainedObjects.has(objectId)) remaining.add(objectId);
      for (const objectId of remaining) {
        signal.throwIfAborted();
        if (reauthenticate) await reauthenticate();
        guard();
        await rooms.saveFirst({ workspaceId, objectId }, () => {}, signal);
      }
    }
  } catch (error) {
    if (
      error instanceof LiveRoomUnsavedError ||
      error instanceof ServiceHostRetirementConflict ||
      (error instanceof RelayError && ROTATION_DRAIN_REFUSAL_CODES.has(error.code))
    )
      throw relayError("edits-pending", STOP_LIVE_FIRST_MSG);
    throw error;
  }
  sockets?.stopWorkspace(workspaceId);
  host?.reconcile();
  await waitForWorkspaceDrain(storage, workspaceId, signal);
}
