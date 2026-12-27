import { createHash, randomUUID } from "node:crypto";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveAuthorSnapshot } from "@dohc/live-session-contract/live-authorship";
import type { LiveUpdateRefusal } from "@dohc/live-session-contract/live-update-admission";
import { createLiveMarkdownJournalValidator } from "@dohc/ydoc-projection/live-journal-validation";
import {
  cleanupLiveDeliveryFixtures,
  policy,
  registered,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import { createLiveRooms, LiveRoomBindingEndedError } from "./liveRoom.js";
import type { NamedFrameRoomHost } from "./namedLiveFrameHost.js";
import type { NamedFrameHostSession, NamedFrameSync } from "./namedLiveFrameSession.js";
import type { LiveRoomAuthority } from "./storage/types.js";

export const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const hostEpoch = parseHostEpoch(1);
export const ana: LiveAuthorSnapshot = [{ kind: "human", humanId: "ana", humanName: "Ana" }];
export const owner: LiveRoomAuthority = {
  principalKind: "owner",
  principalId: "owner",
  grantId: null,
  grantGeneration: null,
};
export type Fixture = ReturnType<typeof registered>;

export interface Engine {
  /** The engine's next answers, each given instead of committing; then it commits. */
  answers?: (LiveUpdateRefusal | "retry")[];
  /** How many saves reached the engine. */
  saves?: number;
  /** Changes other writers made to the note, which the capture's feed brings in turn. */
  outside?: Uint8Array[];
  /** How many times the room ran the save's check in the validation worker. */
  checks?: number;
}

/**
 * The owner's capture of the note, saving through the real journal. As the real one, its feed
 * ends with the signal it was opened with. It stays quiet unless the test gives outside changes.
 */
function ownerCapture(f: Fixture, engine: Engine = {}): NamedFrameHostSession {
  const lifetime = new AbortController();
  const binding = f.storage.resolveCurrentLiveDocumentBinding({
    document: f.input.evidence.document,
    actor: f.actor,
  });
  // As the relay's own saver opens it.
  if (binding.kind !== "current")
    throw binding.reason === "stale-document"
      ? new LiveRoomBindingEndedError()
      : new Error("The owner's binding is not current.");
  return {
    hostEpoch,
    invalidated: lifetime.signal,
    assertCurrent() {},
    close: () => lifetime.abort(),
    async openSync(_vector, opening): Promise<NamedFrameSync> {
      return {
        binding: binding.binding,
        hostVector: Y.encodeStateVector(f.doc),
        // The note as saved: its baseline and every journal row.
        missingStateUpdate: Y.mergeUpdates([
          Y.encodeStateAsUpdate(f.doc),
          ...f.journalRows().journal.map(rowBytes),
        ]),
        appliedThroughJournalCursor: 0,
        close() {},
        async nextApplied(signal) {
          const both = AbortSignal.any([opening, signal]);
          for (;;) {
            both.throwIfAborted();
            const next = engine.outside?.shift();
            if (next) return { value: { journalCursor: 0, updateBytes: next }, release() {} };
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer);
                both.removeEventListener("abort", done);
                resolve();
              };
              const timer = engine.outside ? setTimeout(done, 5) : undefined;
              both.addEventListener("abort", done);
            });
          }
        },
      };
    },
    async submit(input) {
      engine.saves = (engine.saves ?? 0) + 1;
      const next = engine.answers?.shift();
      if (next === "retry") return { result: "retry", reason: "host-unavailable" } as never;
      if (next) return { result: "refused", reason: next } as never;
      // As the journal does once the binding a capture holds is gone.
      const now = f.storage.resolveCurrentLiveDocumentBinding({
        document: f.input.evidence.document,
        actor: f.actor,
      });
      if (now.kind !== "current") return { result: "refused", reason: "stale-binding" } as never;
      const { result } = f.storage.commitLiveUpdateJournal({
        ...f.capture(input.updateBytes, input.deliveryId),
        ...(input.room ? { room: input.room } : {}),
      });
      if (result.kind !== "accepted") return { result: "refused", reason: result.reason } as never;
      return {
        result: "success",
        ack: {
          deliveryId: input.deliveryId,
          updateDigest: input.updateDigest,
          journalCursor: 1,
          acceptingHostEpoch: hostEpoch,
          localYDocSequence: 1,
          applicationReplayed: false,
        },
      } as never;
    },
  };
}

export function liveRoomFixture() {
  const open: Fixture[] = [];
  const rooms_: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(rooms_.splice(0).map((room) => room.close()));
    for (const f of open.splice(0)) f.close();
    cleanupLiveDeliveryFixtures();
  });
  function note(baselineBytes?: Uint8Array) {
    const f = registered({ deployment: true, ...(baselineBytes ? { baselineBytes } : {}) });
    open.push(f);
    return f;
  }

  function rooms(
    f: Fixture,
    limits: {
      saveEveryMs?: number;
      pauseAfterMs?: number;
      maxNoteBytes?: number;
      policy?: typeof policy;
    } = {},
    engine: Engine = {},
  ) {
    const check = createLiveMarkdownJournalValidator(limits.policy ?? policy);
    const created = createLiveRooms({
      storage: f.storage,
      maxUpdateBytes: 1 << 20,
      maxNoteBytes: limits.maxNoteBytes ?? 1 << 22,
      maxAppliedBytes: 1 << 20,
      policy: limits.policy ?? policy,
      validate: (input) => {
        engine.checks = (engine.checks ?? 0) + 1;
        return check(input);
      },
      // Tests save by leaving unless they set the timer.
      saveEveryMs: limits.saveEveryMs ?? 3_600_000,
      ...(limits.pauseAfterMs === undefined ? {} : { pauseAfterMs: limits.pauseAfterMs }),
      log() {},
      openSaver: async () => ownerCapture(f, engine),
    });
    rooms_.push(created);
    return created;
  }

  return { note, rooms };
}

/** An editor's connection: a page's own Y.Doc behind its capture's access check. */
export function editor(
  f: Fixture,
  room: ReturnType<typeof createLiveRooms>,
  sender: LiveAuthorSnapshot,
  authority: LiveRoomAuthority = owner,
) {
  const lifetime = new AbortController();
  const binding = f.storage.resolveCurrentLiveDocumentBinding({
    document: f.input.evidence.document,
    actor: f.actor,
  });
  if (binding.kind !== "current") throw new Error("Binding is not current.");
  const access = { ended: false };
  const inner = {
    hostEpoch,
    invalidated: lifetime.signal,
    assertCurrent() {
      lifetime.signal.throwIfAborted();
      if (!access.ended) return;
      // As the capture does: a failed read closes it.
      lifetime.abort(new Error("Access ended."));
      lifetime.signal.throwIfAborted();
    },
    close: () => lifetime.abort(),
    openSync: () => Promise.reject(new Error("The room opens no inner sync.")),
    submit: () => Promise.reject(new Error("The room submits nothing inner.")),
    room: {
      document: f.input.evidence.document,
      view: () => binding.binding,
      sender: () => (access.ended ? null : sender),
      authority: () => authority,
    },
  } as unknown as NamedFrameRoomHost;
  const session = room.join(inner);
  const doc = new Y.Doc();
  const signal = new AbortController().signal;
  let sync: NamedFrameSync | undefined;
  return {
    session,
    doc,
    access,
    async open() {
      sync = await session.openSync(Y.encodeStateVector(doc), signal);
      Y.applyUpdate(doc, sync.missingStateUpdate);
      return sync;
    },
    async next() {
      const lease = await sync!.nextApplied(signal);
      Y.applyUpdate(doc, lease.value.updateBytes);
      lease.release();
      return lease.value.journalCursor;
    },
    change(key: string, value: string) {
      const before = Y.encodeStateVector(doc);
      doc.getMap("frontmatter").set(key, value);
      return Y.encodeStateAsUpdate(doc, before);
    },
    submit(bytes: Uint8Array) {
      return session.submit(
        { deliveryId: randomUUID(), updateDigest: hash(bytes), updateBytes: bytes },
        signal,
      );
    },
  };
}

export const rowBytes = (row: Record<string, unknown>) =>
  new Uint8Array(row.update_bytes as Uint8Array);
