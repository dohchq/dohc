import { LiveConnectionLimitError } from "@dohc/live-session-contract/live-connection";
import type { StorageContext } from "./storage/context.js";
import {
  parseAutomationDeclaration,
  parseLiveAuthorContext,
  type LiveAuthorContext,
  type LiveAuthorSnapshot,
} from "@dohc/live-session-contract/live-authorship";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { EngineClient, NativeAppliedPosition } from "@dohc/workspace-engine-client/daemon";
import {
  limitLiveDeclaredAgents,
  liveAuthorCheckpointAnticipated,
} from "./storage/liveAuthorWindow";
import {
  parseRedeemedLiveTicket,
  type RedeemedLiveTicket,
} from "@dohc/live-session-contract/live-ticket";
import {
  LIVE_UPDATE_REFUSAL_VALUES,
  LIVE_UPDATE_RETRY_VALUES,
  parseLiveUpdateDigest,
  parseLiveUpdateIdentifier,
  parseServerDerivedLiveUpdateAuthority,
  type ServerDerivedLiveUpdateAuthority,
  type LiveDocumentKey,
  type LiveUpdateHostApplicationAck,
  type LiveUpdateReceipt,
} from "@dohc/live-session-contract/live-update-admission";
import type { LiveFrameLease } from "@dohc/live-session-contract/live-frame";
import {
  parseLiveObjectBinding,
  type LiveObjectBinding,
} from "@dohc/live-session-contract/live-object-binding";
import type {
  CurrentLiveBindingRequest,
  LiveHostConnectionCoordinate,
  SyncRelayStorage,
} from "./storage.js";
import type { LiveRoomAuthority } from "./storage/types.js";
import {
  snapshotCurrentBindingRequest,
  resolveReadableMemberLiveDocumentBinding,
} from "./storage/liveDocumentAuthority.js";
import type { CapacityLiveAdmissionValidator, LiveCheckTiming } from "./ownerOutboxDelivery.js";
import type { JournalCutReadTiming } from "./storage/types.js";
import {
  asRelayWrite,
  loopHeldBetween,
  recordLiveSubmit,
  sampleRelayLoop,
} from "./relayMainThreadTiming.js";
import type {
  NamedFrameAppliedUpdate,
  NamedFrameHostSession,
  NamedFrameSubmissionResult,
  NamedFrameSync,
} from "./namedLiveFrameSession.js";
import type { NamedFrameChanges } from "./liveHostChanges.js";
import { liveEditors } from "./liveEditors.js";
import {
  admitsWorkspaceLiveAuthorship,
  claimsPersonalAgent,
  deriveLiveAuthorSnapshot,
  personalLiveAuthorSnapshot,
  type TrustedLiveAccount,
} from "./storage/liveAuthorSnapshot.js";

/** What a live room reads from an editor's capture. Each read checks the editor's access first. */
export interface NamedFrameRoomHost extends NamedFrameHostSession {
  readonly room: {
    readonly document: LiveDocumentKey;
    /** The note as this editor is shown it. */
    view(): LiveObjectBinding;
    /** Who an edit from this connection is credited to, or null if it may not claim that. */
    sender(context: LiveAuthorContext | undefined): LiveAuthorSnapshot | null;
    /** The access this connection's edits come in under now. Null for a personal agent. */
    authority(): LiveRoomAuthority | null;
  };
}
import { RelayError } from "./errors.js";
import { createLogLineCap } from "./logLineCap.js";
export {
  createNamedFrameChanges,
  type NamedFrameChangeScope,
  type NamedFrameChanges,
} from "./liveHostChanges.js";

export interface NamedFrameNativeHost {
  readonly client: Pick<
    EngineClient,
    "openLiveAppliedSync" | "readNextLiveApplied" | "readLiveApplicationAck"
  >;
  readonly workspace: string;
  readonly registrationId: number;
  readonly coordinate: LiveHostConnectionCoordinate;
  readonly binding: LiveObjectBinding;
  readonly invalidated: AbortSignal;
  readonly changes: NamedFrameChanges;
  readonly deadlineMs: number;
  nextRequestId(): number;
  /** Uses the existing service/device delivery consumer and signals shared changes on completion. */
  drain(document: LiveDocumentKey, signal: AbortSignal): Promise<unknown>;
  /** Takes the engine's own applied ACK for a delivery, from the drain that applied it, when this host keeps one. */
  takeAppliedAck?(identity: {
    readonly deliveryId: string;
    readonly updateDigest: string;
  }): LiveUpdateHostApplicationAck | undefined;
}
export interface NamedFrameHostBounds {
  readonly maxClientVectorBytes: number;
  readonly maxSyncOutputBytes: number;
  readonly maxAppliedUpdateBytes: number;
  readonly maxSubmissionBytes: number;
  readonly maxAdmissionBytes: number;
}

export interface NamedFrameValidationBudget {
  reserve(): (() => void) | null;
  /** A check larger than this can never be reserved, so it is refused instead of retried. */
  readonly maxBytes: number;
  reserveBytes(size: number): () => void;
}
class ValidationExceedsBudget extends Error {}

/** When one submission reached each step, from `performance.now()`, and where its check spent its time. */
interface SubmitTiming {
  readonly startedAt: number;
  /** The last journal commit's start and end. */
  commitAt?: number;
  committedAt?: number;
  /** The journal admitted it, so the rest is its application and ACK read. */
  admitted?: boolean;
  /** Waiting for earlier saves of the same note to commit or give up. */
  queueMs: number;
  /** Waiting for a validation slot, over every attempt. */
  waitMs: number;
  /** Reading a personal agent's access again from Postgres. */
  freshMs: number;
  /** Times the check read a cut and validated it. */
  attempts: number;
  /** The last cut read: its rows, their bytes, and the checkpoint's bytes. */
  rows?: number;
  suffixBytes?: number;
  checkpointBytes?: number;
  readonly cut: JournalCutReadTiming;
  readonly check: LiveCheckTiming;
}
const newSubmitTiming = (): SubmitTiming => {
  // A resting loop sampler starts first, so its samples cover this submission from its start.
  sampleRelayLoop();
  return {
    startedAt: performance.now(),
    queueMs: 0,
    waitMs: 0,
    freshMs: 0,
    attempts: 0,
    cut: { queryMs: 0, verifyMs: 0, copyMs: 0 },
    check: { hopMs: 0, replayMs: 0, projectionMs: 0, workerOtherMs: 0 },
  };
};
const SLOW_SUBMIT_MS = 500;
const RESULT_WORDS: readonly string[] = [
  "success",
  ...LIVE_UPDATE_REFUSAL_VALUES,
  ...LIVE_UPDATE_RETRY_VALUES,
];
const submitLines = createLogLineCap();
/**
 * Logs a submission that did not succeed, or took over half a second, with
 * its document id cut to eight characters, who submitted it as the server
 * knows them, timings and a fixed result word. Each document
 * and result logs at most once a minute; the next line counts what it held back.
 */
function reportLiveSubmit(
  objectId: string,
  submitter: CurrentLiveBindingRequest["actor"]["kind"],
  timing: SubmitTiming,
  answer: NamedFrameSubmissionResult,
  nowMs: number,
) {
  const word = answer.result === "success" ? answer.result : answer.reason;
  const result = RESULT_WORDS.includes(word) ? word : "unrecognized";
  const ms = (from: number | undefined, to: number | undefined) =>
    from === undefined || to === undefined ? null : Math.round(to - from);
  const round = (value: number) => Math.round(value * 10) / 10;
  const held = loopHeldBetween(timing.startedAt, nowMs);
  const figures = {
    checkMs: ms(timing.startedAt, timing.commitAt ?? nowMs),
    queueMs: round(timing.queueMs),
    waitMs: round(timing.waitMs),
    queryMs: round(timing.cut.queryMs),
    verifyMs: round(timing.cut.verifyMs),
    copyMs: round(timing.cut.copyMs),
    hopMs: round(timing.check.hopMs),
    replayMs: round(timing.check.replayMs),
    projectionMs: round(timing.check.projectionMs),
    workerOtherMs: round(timing.check.workerOtherMs),
    freshMs: round(timing.freshMs),
    commitMs: ms(timing.commitAt, timing.committedAt),
    drainMs: timing.admitted ? ms(timing.committedAt, nowMs) : null,
    loopMaxMs: held && round(held.loopMaxMs),
    loopHeldMs: held && round(held.loopHeldMs),
    attempts: timing.attempts,
    rows: timing.rows ?? null,
    suffixBytes: timing.suffixBytes ?? null,
    checkpointBytes: timing.checkpointBytes ?? null,
  };
  recordLiveSubmit(result, figures);
  if (result === "success" && nowMs - timing.startedAt <= SLOW_SUBMIT_MS) return;
  // Keyed by the whole id, so two documents that share a logged prefix keep their own minute.
  const repeated = submitLines(`${objectId} ${result}`, nowMs);
  if (repeated === undefined) return;
  try {
    console.error("Live submit answered.", {
      submitter,
      object: objectId.slice(0, 8),
      ...figures,
      result,
      ...(repeated ? { repeated } : {}),
    });
  } catch {
    /* Reporting must not change the answer. */
  }
}

/**
 * A personal agent's access read again from Postgres. It rejects with
 * `personal_agent_unavailable` while Postgres can't answer, and otherwise
 * once that access has ended.
 */
export type PersonalFreshRead = () => Promise<unknown>;

/**
 * Waits for a read until `signal` aborts. Other callers may share the read,
 * so a closing session stops waiting for it rather than cancelling it.
 */
export function untilAborted<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void read.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/**
 * One check per note at a time. A save checked beside another save of the same
 * note reads a cut the other's commit moves, so the journal answers it retry and
 * it checks the whole note again. Each storage keeps its notes' queues.
 */
const checkQueues = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Waits until every earlier save of the note has committed or given up, or
 * until `signal` aborts. The caller runs the returned function when it commits
 * or gives up, which lets the next save in.
 */
async function enterCheckQueue(storage: object, document: LiveDocumentKey, signal: AbortSignal) {
  let queues = checkQueues.get(storage);
  if (!queues) checkQueues.set(storage, (queues = new Map()));
  const key = JSON.stringify([
    document.workspaceId,
    document.mainVersionId,
    document.objectId,
    document.lineageClaimId,
  ]);
  const earlier = queues.get(key) ?? Promise.resolve();
  let leave!: () => void;
  const mine = new Promise<void>((resolve) => {
    leave = resolve;
  });
  // A save that gives up while queued lets the next in only after the saves ahead of it.
  const tail = earlier.then(() => mine);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  try {
    await untilAborted(earlier, signal);
  } catch (error) {
    leave();
    throw error;
  }
  return leave;
}

/**
 * Wraps an established authenticated native registration. It never owns host
 * retirement. A personal agent's capture reads its access again before its
 * initial sync, each update it is sent, and each update admitted.
 */
export function captureNamedLiveFrameHost(options: {
  ticket: RedeemedLiveTicket;
  actor: CurrentLiveBindingRequest["actor"];
  trustedAccount?: TrustedLiveAccount;
  storage: SyncRelayStorage;
  native: NamedFrameNativeHost;
  bounds: NamedFrameHostBounds;
  validate: CapacityLiveAdmissionValidator;
  reserveBytes?: (size: number) => () => void;
  validationBudget?: NamedFrameValidationBudget;
  fresh?: PersonalFreshRead;
  guard?: () => void;
  personOnly?: boolean;
}): NamedFrameRoomHost & { readonly ticket: RedeemedLiveTicket } {
  const ticket = parseRedeemedLiveTicket(options.ticket);
  Object.freeze(ticket.binding.selectorPaths);
  Object.freeze(ticket.binding);
  Object.freeze(ticket.authority);
  Object.freeze(ticket);
  const kind = ticket.authority.principalKind;
  if (kind === "personal" ? !options.fresh : (kind !== "named" && kind !== "link") || options.fresh)
    throw new TypeError("Invalid live host capture.");
  return {
    ...captureLiveFrameHost({
      ...options,
      binding: ticket.binding,
      authority: ticket.authority,
      hostEpoch: ticket.hostEpoch,
    }),
    ticket,
  };
}

/**
 * The owner route supplies the authenticated account, never an identity from a
 * frame. A phone's connection also supplies `guard`, which throws once its
 * sign-in or the phone's access ends; every check of the capture runs it.
 */
export function captureOwnerLiveFrameHost(options: {
  authenticatedUserId: string;
  trustedAccount?: TrustedLiveAccount;
  storage: SyncRelayStorage;
  native: NamedFrameNativeHost;
  bounds: NamedFrameHostBounds;
  validate: CapacityLiveAdmissionValidator;
  reserveBytes?: (size: number) => () => void;
  validationBudget?: NamedFrameValidationBudget;
  guard?: () => void;
  /** Refuses an edit that names an agent or an automation, as a browser's edits are the owner's own. */
  personOnly?: boolean;
}): NamedFrameRoomHost {
  const binding = parseLiveObjectBinding(options.native.binding);
  const document = {
    workspaceId: binding.workspaceId,
    mainVersionId: binding.mainVersionId,
    objectId: binding.objectId,
    lineageClaimId: binding.lineageClaimId,
  };
  const request = snapshotCurrentBindingRequest({
    document,
    actor: { kind: "owner", userId: options.authenticatedUserId },
  });
  const current = options.storage.resolveCurrentLiveDocumentBinding(request);
  if (current.kind !== "current") throw new Error("Owner live authority is unavailable.");
  return captureLiveFrameHost({
    ...options,
    actor: request.actor,
    binding: current.binding,
    authority: current.authority,
    hostEpoch: current.host.hostEpoch,
  });
}

function captureLiveFrameHost(options: {
  actor: CurrentLiveBindingRequest["actor"];
  trustedAccount?: TrustedLiveAccount;
  binding: LiveObjectBinding;
  authority: ServerDerivedLiveUpdateAuthority;
  hostEpoch: NamedFrameNativeHost["coordinate"]["hostEpoch"];
  storage: SyncRelayStorage;
  native: NamedFrameNativeHost;
  bounds: NamedFrameHostBounds;
  validate: CapacityLiveAdmissionValidator;
  reserveBytes?: (size: number) => () => void;
  validationBudget?: NamedFrameValidationBudget;
  fresh?: PersonalFreshRead;
  guard?: () => void;
  personOnly?: boolean;
}): NamedFrameRoomHost {
  const guard = options.guard;
  const binding = parseLiveObjectBinding(options.binding);
  Object.freeze(binding.selectorPaths);
  Object.freeze(binding);
  const authority = Object.freeze(parseServerDerivedLiveUpdateAuthority(options.authority));
  const freshRead = options.fresh;
  const hostEpoch = options.hostEpoch;
  const { storage } = options;
  const trustedAccount = options.trustedAccount
    ? Object.freeze({ ...options.trustedAccount })
    : undefined;
  const original = options.native;
  const native = {
    ...original,
    coordinate: { ...original.coordinate },
    binding: parseLiveObjectBinding(original.binding),
    nextRequestId: original.nextRequestId.bind(original),
    drain: original.drain.bind(original),
  };
  const bounds = { ...options.bounds };
  const validate = options.validate;
  for (const value of [
    bounds.maxClientVectorBytes,
    bounds.maxSyncOutputBytes,
    bounds.maxAppliedUpdateBytes,
    bounds.maxSubmissionBytes,
    bounds.maxAdmissionBytes,
    native.registrationId,
    native.deadlineMs,
  ]) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new TypeError("Invalid named native frame bound.");
  }
  if (native.deadlineMs > 0xffff_ffff) throw new TypeError("Invalid live host capture.");
  if (bounds.maxSyncOutputBytes < 2 || bounds.maxAppliedUpdateBytes < 2)
    throw new TypeError("Invalid named native frame bound.");
  for (const field of [
    "workspaceId",
    "mainVersionId",
    "objectId",
    "lineageClaimId",
    "currentPath",
    "restoreFenceGeneration",
  ] as const) {
    if (native.binding[field] !== binding[field])
      throw new Error("Native registration binding changed.");
  }
  const document: LiveDocumentKey = {
    workspaceId: binding.workspaceId,
    mainVersionId: binding.mainVersionId,
    objectId: binding.objectId,
    lineageClaimId: binding.lineageClaimId,
  };
  const actor = Object.freeze(
    snapshotCurrentBindingRequest({ document, actor: options.actor }).actor,
  );
  if (actor.kind !== authority.principalKind) throw new TypeError("Live host actor kind changed.");
  if ((authority.principalKind === "personal") !== (freshRead !== undefined))
    throw new TypeError("Invalid live host capture.");
  // What this editor is shown, which the opening check reads from its current
  // binding: an owner sees binding, a recipient its own share's view. Accepted
  // events carry binding, the lineage's one recorded binding, for every editor.
  let wireBinding: LiveObjectBinding | undefined;
  const standing = storage.captureStanding();
  const lifetime = new AbortController();
  let opened = false,
    submitting = false,
    editable = true;
  let unsubscribe: (() => void) | undefined;
  const close = () => {
    lifetime.abort(new Error("Named host capture closed."));
    unsubscribe?.();
    unsubscribe = undefined;
    native.invalidated.removeEventListener("abort", close);
    storage.unavailable.removeEventListener("abort", close);
  };
  function check(caller?: AbortSignal) {
    caller?.throwIfAborted();
    lifetime.signal.throwIfAborted();
    try {
      standing();
      guard?.();
      // A recipient's share stands while it covers the document under the same
      // grant generation. The session also ends when what that share shows
      // changes, so reopening shows the new view.
      let current = storage.resolveCurrentLiveDocumentBinding({ document, actor });
      editable = current.kind === "current";
      if (!editable && wireBinding && actor.kind === "named") {
        current = resolveReadableMemberLiveDocumentBinding(storage as StorageContext, {
          document,
          actor,
        });
      }
      if (current.kind === "current") wireBinding ??= current.view;
      if (
        native.invalidated.aborted ||
        current.kind !== "current" ||
        hostEpoch !== native.coordinate.hostEpoch ||
        !isDeepStrictEqual(current.binding, binding) ||
        !isDeepStrictEqual(current.authority, authority) ||
        !isDeepStrictEqual(current.host, native.coordinate) ||
        !isDeepStrictEqual(current.view, wireBinding)
      ) {
        throw new Error("Named host standing changed.");
      }
    } catch (error) {
      close();
      throw error;
    }
  }
  // A personal agent's access, read again from Postgres before anything is sent.
  async function fresh(signal: AbortSignal) {
    if (!freshRead) return;
    await untilAborted(freshRead(), signal);
    check(signal);
  }
  const request = () => ({
    id: native.nextRequestId(),
    workspace: native.workspace,
    registrationId: native.registrationId,
    deadlineMs: native.deadlineMs,
  });
  const signalFor = (caller: AbortSignal) => AbortSignal.any([caller, lifetime.signal]);
  native.invalidated.addEventListener("abort", close, { once: true });
  storage.unavailable.addEventListener("abort", close, { once: true });
  try {
    unsubscribe = native.changes.subscribe(
      () => {
        try {
          check();
        } catch {
          /* check invalidates this capture. */
        }
      },
      { kind: "standing", document },
    );
    check();
  } catch (error) {
    close();
    throw error;
  }

  function pendingChange(signal: AbortSignal) {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const remove = native.changes.subscribe(resolve, { kind: "applied", document });
    signal.addEventListener("abort", resolve, { once: true });
    if (signal.aborted) resolve();
    return {
      promise,
      dispose() {
        remove();
        signal.removeEventListener("abort", resolve);
      },
    };
  }
  async function admitSubmission(
    input: Parameters<NamedFrameHostSession["submit"]>[0],
    caller: AbortSignal,
    timing: SubmitTiming,
  ): Promise<NamedFrameSubmissionResult> {
    check(caller);
    if (!editable) return { result: "refused", reason: "authority-refused" };
    if (submitting) throw new Error("A named submission already owns admission.");
    let releaseBytes: (() => void) | undefined, releaseValidation: (() => void) | undefined;
    const releaseValidationBytes = () => {
      releaseBytes?.();
      releaseBytes = undefined;
    };
    submitting = true;
    const signal = signalFor(caller);
    try {
      const deliveryId = parseLiveUpdateIdentifier(input.deliveryId),
        updateDigest = parseLiveUpdateDigest(input.updateDigest);
      const updateBytes = input.updateBytes;
      const trustedAutomation =
        input.trustedAutomation === undefined
          ? undefined
          : parseAutomationDeclaration(input.trustedAutomation);
      const trustedAutomationPress =
        input.trustedAutomationPress === undefined
          ? undefined
          : {
              hostPressId: parseLiveUpdateIdentifier(input.trustedAutomationPress.hostPressId),
              automationId: parseLiveUpdateIdentifier(input.trustedAutomationPress.automationId),
            };
      if (trustedAutomation && actor.kind !== "owner")
        return { result: "refused", reason: "authority-refused" };
      if (trustedAutomationPress && (!trustedAutomation || actor.kind !== "owner"))
        return { result: "refused", reason: "authority-refused" };
      const trustedAutomationGrant = input.trustedAutomationGrant;
      if (
        trustedAutomationGrant &&
        (!trustedAutomation || actor.kind !== "owner" || trustedAutomationPress)
      )
        return { result: "refused", reason: "authority-refused" };
      // A live room saves on the owner's capture.
      const room = input.room;
      if (room && (actor.kind !== "owner" || trustedAutomation || input.authorContext))
        return { result: "refused", reason: "authority-refused" };
      // A personal agent's authorship comes from its authority, so any context it sends is ignored.
      const authorContext =
        input.authorContext === undefined || freshRead
          ? undefined
          : parseLiveAuthorContext(input.authorContext);
      // Only the relay attributes work to a personal agent.
      if (!trustedAutomation && claimsPersonalAgent(authorContext))
        return { result: "refused", reason: "provenance-refused" };
      if (options.personOnly && (trustedAutomation || authorContext?.agent))
        return { result: "refused", reason: "provenance-refused" };
      if (updateBytes.length < 1) return { result: "refused", reason: "invalid-update" };
      if (updateBytes.length > bounds.maxSubmissionBytes)
        return { result: "refused", reason: "capacity-refused" };
      if (createHash("sha256").update(updateBytes).digest("hex") !== updateDigest)
        return { result: "refused", reason: "invalid-update" };
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new Error("Named admission deadline exceeded.")),
        Math.min(native.deadlineMs, 2_147_483_647),
      );
      const admissionSignal = AbortSignal.any([signal, deadline.signal]);
      let receipt: LiveUpdateReceipt;
      let leaveQueue: (() => void) | undefined;
      try {
        const queuedAt = performance.now();
        try {
          leaveQueue = await enterCheckQueue(storage, document, admissionSignal);
        } finally {
          timing.queueMs = performance.now() - queuedAt;
        }
        check(admissionSignal);
        if (options.validationBudget) {
          releaseValidation = options.validationBudget.reserve() ?? undefined;
          if (!releaseValidation) return { result: "retry", reason: "admission-unavailable" };
        }
        let retryDelayMs = 10;
        let waitForCapacity = validate.waitForCapacity?.bind(validate);
        for (;;) {
          releaseValidationBytes();
          const waitAt = performance.now();
          try {
            await waitForCapacity?.(admissionSignal);
          } finally {
            timing.waitMs += performance.now() - waitAt;
          }
          check(admissionSignal);
          if (validate.hasCapacity?.() === false) continue;
          timing.attempts++;
          const read = storage.readLiveUpdateJournalCut(
            { document },
            options.validationBudget
              ? (size) => {
                  const charge = size + 3 * updateBytes.length;
                  if (charge > options.validationBudget!.maxBytes)
                    throw new ValidationExceedsBudget();
                  releaseBytes = options.validationBudget!.reserveBytes(charge);
                }
              : undefined,
            timing.cut,
          );
          if (read.kind !== "cut") return { result: "refused", reason: read.reason };
          const cut = read.cut;
          timing.rows = cut.suffix.length;
          timing.suffixBytes = cut.suffix.reduce((sum, row) => sum + row.bytes.length, 0);
          timing.checkpointBytes = cut.checkpoint.bytes.length;
          if (
            cut.checkpoint.bytes.length +
              cut.suffix.reduce((sum, row) => sum + row.bytes.length, updateBytes.length) >
            bounds.maxAdmissionBytes
          ) {
            return { result: "refused", reason: "capacity-refused" };
          }
          const validation = await validate(
            {
              document,
              currentPath: binding.currentPath,
              checkpoint: cut.checkpoint.bytes,
              suffix: cut.suffix.map((row) => row.bytes),
              candidate: updateBytes,
              retainStateUpdate:
                (room !== undefined &&
                  liveAuthorCheckpointAnticipated(
                    cut.suffix.map((row) => row.metadata),
                    room.authors,
                  )) ||
                (actor.kind === "owner" &&
                  liveAuthorCheckpointAnticipated(
                    cut.suffix.map((row) => row.metadata),
                    [],
                  )) ||
                liveAuthorCheckpointAnticipated(
                  cut.suffix.map((row) => row.metadata),
                  limitLiveDeclaredAgents(
                    cut.suffix.map((row) => row.metadata),
                    authority,
                    trustedAutomation
                      ? [{ kind: "automation", ...trustedAutomation }]
                      : authority.principalKind === "personal"
                        ? personalLiveAuthorSnapshot(storage as StorageContext, authority)
                        : deriveLiveAuthorSnapshot(
                            storage as StorageContext,
                            authority,
                            authorContext,
                            trustedAccount,
                          ),
                  ),
                ),
            },
            admissionSignal,
            timing.check,
          );
          check(admissionSignal);
          if (validation.kind === "retry") {
            waitForCapacity = validation.waitForCapacity.bind(validation);
            continue;
          }
          // Read again from Postgres just before the journal transaction. While
          // it can't answer, nothing is admitted and the agent may try again.
          if (freshRead) {
            const freshAt = performance.now();
            try {
              await untilAborted(freshRead(), admissionSignal);
            } catch (error) {
              admissionSignal.throwIfAborted();
              if (error instanceof RelayError && error.code === "personal_agent_unavailable") {
                check(admissionSignal);
                return { result: "retry", reason: "admission-unavailable" };
              }
              close();
              return { result: "refused", reason: "authority-refused" };
            } finally {
              timing.freshMs += performance.now() - freshAt;
            }
            check(admissionSignal);
          }
          if (
            !room &&
            liveEditors(storage as unknown as SyncRelayStorage).isWorkspaceDraining(
              document.workspaceId,
            )
          )
            return { result: "retry", reason: "admission-unavailable" };
          timing.commitAt = performance.now();
          const committed = asRelayWrite("save", () =>
            storage.commitLiveUpdateJournal({
              host: native.coordinate,
              actor,
              expectedAuthority: authority,
              ...(trustedAccount ? { trustedAccount } : {}),
              ...(trustedAutomation ? { trustedAutomation } : {}),
              ...(trustedAutomationPress ? { trustedAutomationPress } : {}),
              ...(trustedAutomationGrant ? { trustedAutomationGrant } : {}),
              metadata: {
                deliveryId,
                updateDigest,
                binding,
                ...(authorContext ? { authorContext } : {}),
              },
              cutToken: cut,
              validation,
              updateBytes,
              receivedAtMs: Date.now(),
              ...(room ? { room } : {}),
            }),
          );
          timing.committedAt = performance.now();
          if (committed.result.kind === "refused")
            return { result: "refused", reason: committed.result.reason };
          if (committed.result.kind === "retry") {
            releaseValidationBytes();
            await delay(retryDelayMs, undefined, { signal: admissionSignal });
            check(admissionSignal);
            retryDelayMs = Math.min(100, retryDelayMs * 2);
            continue;
          }
          receipt = committed.result.receipt;
          break;
        }
      } catch (error) {
        if (deadline.signal.aborted) {
          check(signal);
          return { result: "retry", reason: "admission-unavailable" };
        }
        throw error;
      } finally {
        leaveQueue?.();
        clearTimeout(timer);
      }
      timing.admitted = true;
      // An ambiguous drain can still have committed the application. Read the exact durable ACK.
      try {
        await native.drain(document, signal);
      } catch {
        check(signal);
      }
      check(signal);
      // The engine's answer to the drain that applied this row, or else the ACK the engine kept for it. Either says the
      // engine had applied the row when it answered, so a kept answer needs no second read.
      const applied = native.takeAppliedAck?.({ deliveryId, updateDigest });
      const ack =
        applied &&
        applied.journalCursor === receipt.journalCursor &&
        applied.acceptingHostEpoch === receipt.acceptingHostEpoch
          ? applied
          : await native.client.readLiveApplicationAck(
              request(),
              { deliveryId, updateDigest },
              signal,
            );
      check(signal);
      if (!ack) return { result: "retry", reason: "application-pending" };
      if (
        ack.deliveryId !== deliveryId ||
        ack.updateDigest !== updateDigest ||
        ack.journalCursor !== receipt.journalCursor ||
        ack.acceptingHostEpoch !== receipt.acceptingHostEpoch
      )
        throw new Error("Native application ACK identity changed.");
      return { result: "success", ack };
    } catch (error) {
      if (error instanceof ValidationExceedsBudget)
        return { result: "refused", reason: "capacity-refused" };
      if (error instanceof LiveConnectionLimitError)
        return { result: "retry", reason: "admission-unavailable" };
      throw error;
    } finally {
      submitting = false;
      releaseValidationBytes();
      releaseValidation?.();
    }
  }
  return {
    hostEpoch,
    invalidated: lifetime.signal,
    assertCurrent: () => check(),
    close,
    room: {
      document,
      authority() {
        check();
        return authority.principalKind === "personal" ? null : authority;
      },
      view() {
        check();
        return wireBinding!;
      },
      sender(context) {
        check();
        // A member who lost Edit keeps reading here but no longer writes.
        if (!editable) return null;
        const authorContext =
          context === undefined || freshRead ? undefined : parseLiveAuthorContext(context);
        if (claimsPersonalAgent(authorContext)) return null;
        if (options.personOnly && authorContext?.agent) return null;
        const snapshot =
          authority.principalKind === "personal"
            ? personalLiveAuthorSnapshot(storage as StorageContext, authority)
            : deriveLiveAuthorSnapshot(
                storage as StorageContext,
                authority,
                authorContext,
                trustedAccount,
              );
        return admitsWorkspaceLiveAuthorship(
          storage as StorageContext,
          document.workspaceId,
          authority,
          snapshot,
        )
          ? snapshot
          : null;
      },
    },
    async openSync(clientVector, caller): Promise<NamedFrameSync> {
      check(caller);
      if (opened || clientVector.byteLength > bounds.maxClientVectorBytes)
        throw new Error("Named sync is unavailable.");
      opened = true;
      const signal = signalFor(caller);
      await native.drain(document, signal);
      check(signal);
      const initial = await native.client.openLiveAppliedSync(
        request(),
        clientVector,
        { maxInputBytes: bounds.maxClientVectorBytes, maxOutputBytes: bounds.maxSyncOutputBytes },
        signal,
      );
      check(signal);
      if (!isDeepStrictEqual(initial.binding, native.binding)) {
        close();
        throw new Error("Native sync binding changed.");
      }
      await fresh(signal);
      let position: NativeAppliedPosition = { ...initial.position };
      let held = false,
        pulling = false;
      const feed = new AbortController();
      const feedSignal = AbortSignal.any([signal, feed.signal]);
      return {
        binding: wireBinding!,
        hostVector: initial.hostVector,
        missingStateUpdate: initial.missingStateUpdate,
        appliedThroughJournalCursor: position.journalCursor,
        close() {
          feed.abort();
        },
        async nextApplied(callerSignal): Promise<LiveFrameLease<NamedFrameAppliedUpdate>> {
          const signal = AbortSignal.any([feedSignal, callerSignal]);
          check(signal);
          if (held || pulling) throw new Error("An applied read already owns output.");
          pulling = true;
          try {
            for (;;) {
              // Arm before reading. A commit during an empty read resolves this same wake.
              const changed = pendingChange(signal);
              try {
                const next = await native.client.readNextLiveApplied(
                  request(),
                  position,
                  bounds.maxAppliedUpdateBytes,
                  signal,
                );
                check(signal);
                if (next) {
                  // Asked after the engine read, so even a shared read began after it.
                  await fresh(signal);
                  let releaseBytes = options.reserveBytes?.(next.updateBytes.byteLength);
                  try {
                    if (
                      next.position.eventCount !== position.eventCount + 1 ||
                      next.position.journalCursor <= position.journalCursor ||
                      next.ack.journalCursor !== next.position.journalCursor
                    )
                      throw new Error("Native applied cursor changed.");
                    position = { ...next.position };
                    held = true;
                    let released = false;
                    const releaseOutput = releaseBytes;
                    releaseBytes = undefined;
                    return {
                      value: {
                        journalCursor: next.position.journalCursor,
                        updateBytes: next.updateBytes,
                      },
                      release() {
                        if (!released) {
                          released = true;
                          held = false;
                          releaseOutput?.();
                        }
                      },
                    };
                  } finally {
                    releaseBytes?.();
                  }
                }
                await changed.promise;
                check(signal);
              } finally {
                changed.dispose();
              }
            }
          } finally {
            pulling = false;
          }
        },
      };
    },
    async submit(input, caller) {
      const timing = newSubmitTiming();
      const answer = await admitSubmission(input, caller, timing);
      reportLiveSubmit(document.objectId, actor.kind, timing, answer, performance.now());
      return answer;
    },
  };
}
