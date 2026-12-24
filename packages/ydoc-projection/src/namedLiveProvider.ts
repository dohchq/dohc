import * as Y from "yjs";
import {
  createLiveFrameSession,
  decodeLiveFrameSync,
  encodeLiveFrame,
  LiveFrameError,
  type LiveFrame,
  type LiveFrameBegin,
  type LiveFrameSessionPolicy,
  type LiveMembershipFrame,
} from "@dohc/live-session-contract/live-frame";
import {
  parseLiveObjectBinding,
  type LiveObjectBinding,
} from "@dohc/live-session-contract/live-object-binding";
import type { LiveUpdateHostApplicationAck } from "@dohc/live-session-contract/live-update-admission";
import { parseLiveAuthorContext, type LiveAuthorContext } from "@dohc/live-session-contract";
import {
  applyUpdateFindingRemovedText,
  DeletedText,
  findUnsentText,
  type RemovedText,
  type UnsentText,
} from "@dohc/ydoc-projection/removed-text";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";

export interface NamedLiveProviderLimits {
  readonly frames: LiveFrameSessionPolicy;
  readonly maxPendingUpdateBytes: number;
  readonly maxPendingUpdates: number;
  readonly maxDeliveryAttempts: number;
}

/** The authenticated adapter supplies one ordered binary route. close must settle pending sends. */
export interface NamedLiveTransport {
  /** Borrow bytes until completion; completion means transport release, not host application. */
  send(bytes: Uint8Array): Promise<void>;
  close(): void;
}

export interface NamedLiveProviderState {
  readonly status: "disconnected" | "connecting" | "syncing" | "live" | "quarantined" | "closed";
  readonly reason: string | null;
  readonly binding: LiveObjectBinding | null;
  readonly hostEpoch: number | null;
  readonly pendingUpdates: number;
  /** Edits the host has not taken: queued, or refused before the queue. `unsentText()` reads them. */
  readonly unsent: boolean;
  readonly pendingBytes: number;
  /** Host application evidence reported by the authenticated route; this is not settlement. */
  readonly lastApplied: LiveUpdateHostApplicationAck | null;
  /** A bounded current subset. An overflowed snapshot cannot establish departures by omission. */
  readonly membership: LiveMembershipFrame | null;
  /** The page isn't live but holds the note, from the host's early state or from being live, and takes edits that wait until it is. */
  readonly typingAhead: boolean;
  /** The page has held the note since its host's early state or its first sync, through any stop after. */
  readonly holds: boolean;
}

interface PendingUpdate {
  readonly id: string;
  readonly bytes: Uint8Array;
  digest?: string;
  readonly epochs: number[];
  // Missing on an edit taken ahead before the page knew its recording context; its first send records it.
  authorContext?: LiveAuthorContext;
}
interface Transfer {
  readonly begin: LiveFrameBegin;
  readonly bytes: Uint8Array;
  begun: boolean;
  offset: number;
}
interface Route {
  readonly transport: NamedLiveTransport;
  readonly protocol: ReturnType<typeof createLiveFrameSession>;
  readonly controls: LiveFrame[];
  epoch?: number;
  maxFrameBytes: number;
  // The smaller of this page's and the host's per-update limits; the frame session refuses a larger submit.
  maxUpdateBytes: number;
  nextTransfer: number;
  transfer?: Transfer;
  vectorSent: boolean;
  awaitingAck: boolean;
  retryDelayMs: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  pumping: boolean;
  receiving: Promise<void>;
  grantedBytes: number;
  grantedFrames: number;
  receivedCursor: number;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function sameBinding(left: LiveObjectBinding, right: LiveObjectBinding): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
/** The provider stopped because the relay replaced the note's lineage. Only a new provider can open the new one. */
export const LINEAGE_REPLACED = "lineage-replaced";
const REMOTE = Symbol("named-live-remote");
/** The Yjs origin of every change the provider takes from its host, the first sync included. */
export const NAMED_LIVE_REMOTE: unknown = REMOTE;

/**
 * Client protocol only. The route adapter must authenticate, validate admission,
 * apply through the current host, and emit ACKs only from that durable result.
 * The editor must honor status before mutating doc. A refused edit keeps doc as
 * an in-memory draft; reconnecting a quarantined provider is deliberately forbidden.
 */
export function createNamedLiveProvider(
  input: NamedLiveProviderLimits,
  expectedDocument?: Pick<LiveObjectBinding, "objectId"> &
    Partial<Pick<LiveObjectBinding, "workspaceId">>,
  recordingContext?: LiveAuthorContext | (() => LiveAuthorContext),
  initialBinding?: LiveObjectBinding,
) {
  const expected = expectedDocument && { ...expectedDocument };
  const initial = initialBinding && parseLiveObjectBinding(initialBinding);
  const limits: NamedLiveProviderLimits = {
    frames: { ...input.frames, receive: { ...input.frames.receive } },
    maxPendingUpdateBytes: input.maxPendingUpdateBytes,
    maxPendingUpdates: input.maxPendingUpdates,
    maxDeliveryAttempts: input.maxDeliveryAttempts,
  };
  // Reuse the codec's role-specific policy validation before a route exists.
  createLiveFrameSession("client", limits.frames).close();
  for (const value of [
    limits.maxPendingUpdateBytes,
    limits.maxPendingUpdates,
    limits.maxDeliveryAttempts,
  ]) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new TypeError("Invalid named provider limits.");
  }
  const doc = new Y.Doc();
  declareBodySequence(doc);
  const pending: PendingUpdate[] = [];
  const listeners = new Set<(state: NamedLiveProviderState) => void>();
  const removedListeners = new Set<(removed: RemovedText) => void>();
  // Every client whose changes this page sent. A desktop editor applies its own doc's
  // updates here, so its typing carries that doc's client, not this one's.
  const ownClients = new Set([doc.clientID]);
  doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.origin === REMOTE) return;
    transaction.afterState.forEach((clock, client) => {
      if ((transaction.beforeState.get(client) ?? 0) < clock) ownClients.add(client);
    });
  });
  const ownText = (item: Y.Item) => ownClients.has(item.id.client);
  function tellRemoved(removed: RemovedText) {
    for (const listener of removedListeners) {
      try {
        listener(removed);
      } catch {
        /* A view listener cannot change delivery ownership. */
      }
    }
  }
  let route: Route | undefined;
  let status: NamedLiveProviderState["status"] = "disconnected",
    reason: string | null = null;
  let binding: LiveObjectBinding | null = null,
    replacement: LiveObjectBinding | null = null,
    hostEpoch: number | null = null;
  let pendingBytes = 0,
    incomingBytes = 0,
    incomingFrames = 0,
    sending = false;
  let lastApplied: LiveUpdateHostApplicationAck | null = null;
  let membership: LiveMembershipFrame | null = null;
  let highestObservedCursor = 0;
  // An early state is taken only before the page sends any route its vector. The host reads a route's first sync
  // after that vector arrives, so on one binding that sync is never older than the early state.
  let seeded = false,
    synced = false,
    vectorAsked = false;
  const typingAhead = () =>
    (seeded || synced) && status !== "live" && status !== "quarantined" && status !== "closed";
  const contextNow = () =>
    parseLiveAuthorContext(
      typeof recordingContext === "function" ? recordingContext() : recordingContext,
    );
  const state = (): NamedLiveProviderState => ({
    status,
    reason,
    binding: binding && { ...binding, selectorPaths: [...binding.selectorPaths] },
    hostEpoch,
    pendingUpdates: pending.length,
    unsent: pending.length > 0 || refused.length > 0,
    pendingBytes,
    lastApplied: lastApplied && { ...lastApplied },
    membership: membership && { ...membership, members: [...membership.members] },
    typingAhead: typingAhead(),
    holds: seeded || synced,
  });
  function notify() {
    for (const listener of listeners) {
      try {
        listener(state());
      } catch {
        /* A view listener cannot change delivery ownership. */
      }
    }
  }
  const current = (held: Route) => route === held;
  function retire(next: NamedLiveProviderState["status"], why: string | null) {
    const previous = route;
    route = undefined;
    status = next;
    reason = why;
    membership = null;
    clearTimeout(previous?.retryTimer);
    previous?.protocol.close();
    if (previous) {
      previous.controls.length = 0;
      previous.transfer = undefined;
      try {
        previous.transport.close();
      } catch {
        /* The route is already retired. */
      }
    }
    notify();
  }
  const quarantine = (why: string) => retire("quarantined", why);

  function grant(held: Route, bytes: number, frames: number) {
    held.grantedBytes += bytes;
    held.grantedFrames += frames;
    if (!Number.isSafeInteger(held.grantedBytes) || !Number.isSafeInteger(held.grantedFrames)) {
      quarantine("credit-exhausted");
      return;
    }
    // Coalesce outstanding cumulative credit; controls never grow with inbound traffic.
    const credit: LiveFrame = {
      kind: "credit",
      grantedBytes: held.grantedBytes,
      grantedFrames: held.grantedFrames,
    };
    const existing = held.controls.findIndex((frame) => frame.kind === "credit");
    if (existing < 0) held.controls.push(credit);
    else held.controls[existing] = credit;
  }

  async function pump(held: Route): Promise<void> {
    if (!current(held) || held.pumping) return;
    held.pumping = true;
    try {
      while (current(held)) {
        let control = held.controls[0];
        if (!control && !held.transfer) {
          if (held.epoch === undefined) return;
          if (!held.vectorSent) {
            vectorAsked = true;
            const bytes = Y.encodeStateVector(doc);
            if (bytes.length > limits.frames.receive.maxStateVectorBytes) {
              quarantine("vector-limit");
              return;
            }
            const hash = await digest(bytes);
            if (!current(held)) return;
            held.transfer = {
              begin: {
                kind: "begin",
                purpose: "client-vector",
                transferId: held.nextTransfer++,
                totalBytes: bytes.length,
                digest: hash,
              },
              bytes,
              begun: false,
              offset: 0,
            };
          } else if (status === "live" && pending.length && !held.awaitingAck && !held.retryTimer) {
            const update = pending[0]!;
            if (update.epochs.length >= limits.maxDeliveryAttempts) {
              quarantine("delivery-attempt-limit");
              return;
            }
            if (recordingContext !== undefined && !update.authorContext)
              try {
                update.authorContext = contextNow();
              } catch {
                quarantine("invalid-recording-context");
                return;
              }
            update.digest ??= await digest(update.bytes);
            if (!current(held)) return;
            update.epochs.push(held.epoch);
            held.transfer = {
              begin: {
                kind: "begin",
                purpose: "submit-update",
                deliveryId: update.id,
                transferId: held.nextTransfer++,
                totalBytes: update.bytes.length,
                digest: update.digest,
                ...(update.authorContext ? { authorContext: update.authorContext } : {}),
              },
              bytes: update.bytes,
              begun: false,
              offset: 0,
            };
          } else return;
          control = held.controls[0];
        }
        const transfer = held.transfer;
        let frame: LiveFrame;
        if (control) frame = control;
        else if (!transfer!.begun) frame = transfer!.begin;
        else {
          const available = held.protocol.usage().outgoing;
          const overhead =
            encodeLiveFrame(
              { kind: "chunk", transferId: 1, offset: 0, bytes: new Uint8Array(1) },
              held.maxFrameBytes,
            ).length - 1;
          const length =
            Math.min(
              held.maxFrameBytes,
              limits.frames.maxQueuedBytes - available.queuedBytes,
              available.promisedBytes,
            ) - overhead;
          if (
            available.promisedFrames < 1 ||
            available.queuedFrames >= limits.frames.maxQueuedFrames ||
            length < 1
          )
            return;
          frame = {
            kind: "chunk",
            transferId: transfer!.begin.transferId,
            offset: transfer!.offset,
            bytes: transfer!.bytes.subarray(transfer!.offset, transfer!.offset + length),
          };
        }
        let lease;
        try {
          lease = held.protocol.send(frame);
        } catch (error) {
          // A grant can wait on an inbound lease; receive releases it before re-granting and pumping.
          if (error instanceof LiveFrameError && error.reason === "credit") return;
          throw error;
        }
        if (control) held.controls.shift();
        else if (frame.kind === "begin") transfer!.begun = true;
        else if (frame.kind === "chunk") {
          transfer!.offset += frame.bytes.length;
          if (transfer!.offset === transfer!.bytes.length) {
            if (transfer!.begin.purpose === "client-vector") held.vectorSent = true;
            else held.awaitingAck = true;
            held.transfer = undefined;
          }
        }
        sending = true;
        try {
          await held.transport.send(lease.value);
        } finally {
          sending = false;
          lease.release();
        }
      }
    } catch (error) {
      if (current(held)) {
        if (error instanceof LiveFrameError) quarantine(`outbound-${error.reason}`);
        else retire("disconnected", "transport-failed");
      }
    } finally {
      held.pumping = false;
    }
  }

  async function receive(held: Route, bytes: Uint8Array): Promise<void> {
    if (!current(held)) return;
    if (
      !(bytes instanceof Uint8Array) ||
      !(bytes.buffer instanceof ArrayBuffer) ||
      bytes.byteLength > limits.frames.receive.maxFrameBytes ||
      bytes.byteLength > limits.frames.maxQueuedBytes - incomingBytes ||
      incomingFrames >= limits.frames.maxQueuedFrames
    ) {
      quarantine("inbound-limit");
      return;
    }
    const owned = bytes.slice();
    incomingBytes += owned.length;
    incomingFrames++;
    const work = held.receiving
      .then(async () => {
        if (!current(held)) return;
        const lease = held.protocol.receive(owned);
        const { frame, transfer } = lease.value;
        try {
          if (frame.kind === "welcome") {
            if (hostEpoch !== null && frame.hostEpoch < hostEpoch) {
              quarantine("stale-host");
              return;
            }
            held.epoch = frame.hostEpoch;
            hostEpoch = frame.hostEpoch;
            held.maxFrameBytes = Math.min(held.maxFrameBytes, frame.receivePolicy.maxFrameBytes);
            held.maxUpdateBytes = Math.min(held.maxUpdateBytes, frame.receivePolicy.maxUpdateBytes);
            status = "syncing";
            notify();
          } else if (frame.kind === "membership") {
            membership = frame;
            notify();
          } else if (frame.kind === "result") {
            const update = pending[0];
            if (!update || !held.awaitingAck) {
              quarantine("unexpected-result");
              return;
            }
            if (frame.result === "success") {
              if (!update.epochs.includes(frame.ack.acceptingHostEpoch)) {
                quarantine("foreign-ack-epoch");
                return;
              }
              pending.shift();
              pendingBytes -= update.bytes.length;
              if (pending.length === 0 && refused.length === 0) deletedText.clear();
              held.awaitingAck = false;
              held.retryDelayMs = 250;
              reason = null;
              lastApplied = { ...frame.ack };
              highestObservedCursor = Math.max(highestObservedCursor, frame.ack.journalCursor);
              notify();
            } else if (frame.result === "retry") {
              // Drop only this send's uncommitted attempt; earlier application evidence still matters.
              if (frame.reason === "admission-unavailable") update.epochs.pop();
              held.awaitingAck = false;
              reason = frame.reason;
              const backoff =
                frame.reason === "application-pending" || frame.reason === "admission-unavailable";
              held.retryTimer = setTimeout(
                () => {
                  held.retryTimer = undefined;
                  void pump(held);
                },
                backoff ? held.retryDelayMs : 250,
              );
              if (backoff) held.retryDelayMs = Math.min(10_000, held.retryDelayMs * 2);
              notify();
            } else quarantine(frame.reason);
          } else if (frame.kind === "close") {
            if (frame.reason === "route-fenced" || frame.reason === "protocol-invalid")
              quarantine(frame.reason);
            else retire("disconnected", frame.reason);
          }
          if (transfer && current(held)) {
            const { begin, bytes: content } = transfer.value;
            const hash = await digest(content);
            if (!current(held)) return;
            if (hash !== begin.digest) {
              quarantine("digest-mismatch");
              return;
            }
            if (begin.purpose === "initial-sync") {
              const sync = decodeLiveFrameSync(content, limits.frames.receive);
              const known = binding ?? initial;
              if (
                sync.binding.mainVersionId !== "main" ||
                (expected &&
                  ((expected.workspaceId !== undefined &&
                    sync.binding.workspaceId !== expected.workspaceId) ||
                    sync.binding.objectId !== expected.objectId)) ||
                (known && !sameBinding(known, sync.binding))
              ) {
                if (
                  known &&
                  known.lineageClaimId !== sync.binding.lineageClaimId &&
                  sameBinding(
                    { ...known, lineageClaimId: sync.binding.lineageClaimId },
                    sync.binding,
                  )
                ) {
                  replacement = parseLiveObjectBinding(sync.binding);
                  quarantine(LINEAGE_REPLACED);
                } else quarantine("binding-changed");
                return;
              }
              if (begin.appliedThroughJournalCursor < highestObservedCursor) {
                quarantine("stale-sync-cut");
                return;
              }
              const hostVector = Y.decodeStateVector(sync.hostVector);
              const { ds } = Y.decodeUpdate(sync.missingStateUpdate);
              // Yjs observers run synchronously; record attribution before they can retire the route.
              binding = parseLiveObjectBinding(sync.binding);
              held.receivedCursor = begin.appliedThroughJournalCursor;
              highestObservedCursor = begin.appliedThroughJournalCursor;
              const removed = applyUpdateFindingRemovedText(
                doc,
                sync.missingStateUpdate,
                REMOTE,
                () => ds,
                ownText,
              );
              if (removed) tellRemoved(removed);
              if (!current(held)) return;
              const appliedVector = Y.decodeStateVector(Y.encodeStateVector(doc));
              if (
                [...hostVector].some(([client, clock]) => (appliedVector.get(client) ?? 0) < clock)
              ) {
                quarantine("incomplete-sync");
                return;
              }
              held.controls.push({
                kind: "sync-applied",
                appliedThroughJournalCursor: begin.appliedThroughJournalCursor,
              });
              synced = true;
              status = "live";
              notify();
            } else if (begin.purpose === "applied-update") {
              if (begin.journalCursor <= held.receivedCursor) {
                quarantine("stale-update-cursor");
                return;
              }
              const { ds } = Y.decodeUpdate(content);
              held.receivedCursor = begin.journalCursor;
              highestObservedCursor = Math.max(highestObservedCursor, begin.journalCursor);
              const removed = applyUpdateFindingRemovedText(
                doc,
                content,
                REMOTE,
                () => ds,
                ownText,
              );
              if (removed) tellRemoved(removed);
              if (!current(held)) return;
            } else quarantine("unexpected-transfer");
          }
        } finally {
          transfer?.release();
          lease.release();
        }
        if (current(held)) {
          if (frame.kind === "begin" || frame.kind === "chunk") grant(held, owned.length, 1);
          void pump(held);
        }
      })
      .catch(() => {
        if (current(held)) quarantine("invalid-frame");
      })
      .finally(() => {
        incomingBytes -= owned.length;
        incomingFrames--;
      });
    held.receiving = work;
    await work;
  }

  // Edits the page refused and never queued, so its review still shows them.
  const refused: Uint8Array[] = [];
  // Which of this page's deletes removed text, so formatting it removed doesn't count.
  const deletedText = new DeletedText();
  function noteDeletes(transaction: Y.Transaction) {
    if (transaction.origin !== REMOTE) deletedText.note(transaction);
  }
  function refuse(why: string, bytes: Uint8Array) {
    refused.push(bytes.slice());
    quarantine(why);
  }
  function localUpdate(bytes: Uint8Array, origin: unknown) {
    if (origin === REMOTE || status === "closed" || status === "quarantined") return;
    if (status !== "live" && !typingAhead()) {
      refuse("edit-while-unavailable", bytes);
      return;
    }
    if (bytes.length > limits.frames.receive.maxUpdateBytes) {
      refuse("pending-update-limit", bytes);
      return;
    }
    let authorContext: LiveAuthorContext | undefined;
    if (recordingContext !== undefined)
      try {
        authorContext = contextNow();
      } catch {
        // A link page learns its identity with its first ticket, which can come after the edits it took ahead.
        if (status === "live") {
          refuse("invalid-recording-context", bytes);
          return;
        }
      }
    // Edits made while an update is in flight leave together as one update, so
    // typing costs one host admission per round trip rather than one per key.
    // The head is never merged: it may have been sent, and a retry must resend
    // its exact deliveryId and bytes.
    const last = pending.length > 1 ? pending[pending.length - 1]! : undefined;
    const merged =
      last &&
      last.epochs.length === 0 &&
      JSON.stringify(last.authorContext) === JSON.stringify(authorContext)
        ? Y.mergeUpdates([last.bytes, bytes])
        : undefined;
    if (
      last &&
      merged &&
      merged.length <= (route?.maxUpdateBytes ?? limits.frames.receive.maxUpdateBytes) &&
      merged.length - last.bytes.length <= limits.maxPendingUpdateBytes - pendingBytes
    ) {
      pending[pending.length - 1] = { ...last, bytes: merged };
      pendingBytes += merged.length - last.bytes.length;
    } else {
      if (
        bytes.length > limits.maxPendingUpdateBytes - pendingBytes ||
        pending.length >= limits.maxPendingUpdates
      ) {
        refuse("pending-update-limit", bytes);
        return;
      }
      pending.push({
        id: crypto.randomUUID(),
        bytes: bytes.slice(),
        epochs: [],
        ...(authorContext ? { authorContext } : {}),
      });
      pendingBytes += bytes.length;
    }
    notify();
    if (route) void pump(route);
  }
  doc.on("afterTransaction", noteDeletes);
  doc.on("update", localUpdate);
  const unconfirmed = (): readonly Uint8Array[] => [
    ...pending.map(({ bytes }) => bytes),
    ...refused,
  ];

  return {
    doc,
    state,
    subscribe(listener: (value: NamedLiveProviderState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /**
     * Takes the host's early state, an initial sync's bytes through `throughJournalCursor`, so the page can be
     * edited before it is live. Refused once any route has been sent the page's vector, or when the state does not
     * fit this document.
     */
    seed(bytes: Uint8Array, throughJournalCursor: number): boolean {
      if (seeded || vectorAsked || synced || status === "closed" || status === "quarantined")
        return false;
      if (!Number.isSafeInteger(throughJournalCursor) || throughJournalCursor < 0) return false;
      let sync: ReturnType<typeof decodeLiveFrameSync>,
        hostVector: Map<number, number>,
        parsed: LiveObjectBinding;
      try {
        sync = decodeLiveFrameSync(bytes, limits.frames.receive);
        hostVector = Y.decodeStateVector(sync.hostVector);
        Y.decodeUpdate(sync.missingStateUpdate);
        parsed = parseLiveObjectBinding(sync.binding);
      } catch {
        return false;
      }
      if (
        parsed.mainVersionId !== "main" ||
        (expected &&
          ((expected.workspaceId !== undefined && parsed.workspaceId !== expected.workspaceId) ||
            parsed.objectId !== expected.objectId))
      )
        return false;
      binding = parsed;
      highestObservedCursor = throughJournalCursor;
      Y.applyUpdate(doc, sync.missingStateUpdate, REMOTE);
      const appliedVector = Y.decodeStateVector(Y.encodeStateVector(doc));
      if ([...hostVector].some(([client, clock]) => (appliedVector.get(client) ?? 0) < clock)) {
        quarantine("incomplete-sync");
        return false;
      }
      seeded = true;
      notify();
      return true;
    },
    /** The binding that replaced this provider's lineage; null unless it stopped with `lineage-replaced`. */
    replacement: () =>
      replacement && { ...replacement, selectorPaths: [...replacement.selectorPaths] },
    /** The updates the host hasn't applied, in order: queued, then refused before the queue. Borrowed bytes. */
    unconfirmed,
    /** What this page's unsaved changes typed that the note still shows; null with none. */
    unsentText(): UnsentText | null {
      const unsent = unconfirmed();
      return unsent.length ? findUnsentText(doc, Y.mergeUpdates([...unsent]), deletedText) : null;
    },
    /** This page's own text that someone else's change removed without having seen it. */
    onRemovedText(listener: (removed: RemovedText) => void) {
      removedListeners.add(listener);
      return () => {
        removedListeners.delete(listener);
      };
    },
    connect(transport: NamedLiveTransport) {
      if (status === "closed" || status === "quarantined")
        throw new Error("The provider cannot reconnect.");
      if (sending || incomingFrames) throw new Error("The previous transport still owns work.");
      if (route) retire("disconnected", "replaced");
      const held: Route = {
        transport,
        protocol: createLiveFrameSession("client", limits.frames),
        controls: [{ kind: "hello", receivePolicy: limits.frames.receive }],
        maxFrameBytes: limits.frames.receive.maxFrameBytes,
        maxUpdateBytes: limits.frames.receive.maxUpdateBytes,
        nextTransfer: 1,
        vectorSent: false,
        awaitingAck: false,
        retryDelayMs: 250,
        pumping: false,
        receiving: Promise.resolve(),
        grantedBytes: 0,
        grantedFrames: 0,
        receivedCursor: 0,
      };
      route = held;
      status = "connecting";
      reason = null;
      grant(held, limits.frames.maxQueuedBytes, limits.frames.maxQueuedFrames);
      notify();
      void pump(held);
      return {
        receive: (bytes: Uint8Array) => receive(held, bytes),
        disconnect() {
          if (current(held)) retire("disconnected", "transport-closed");
        },
        /** Waits for currently admitted receive work; adapter send completion is separate. */
        settled: () => held.receiving,
      };
    },
    close() {
      retire("closed", null);
      doc.off("afterTransaction", noteDeletes);
      doc.off("update", localUpdate);
      listeners.clear();
      removedListeners.clear();
    },
  };
}
