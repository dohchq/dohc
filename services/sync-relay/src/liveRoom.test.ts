import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveAuthorSnapshot } from "@dohc/live-session-contract/live-authorship";
import type { LiveUpdateRefusal } from "@dohc/live-session-contract/live-update-admission";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import {
  createLiveMarkdownJournalValidator,
  WORKER_LIVE_VALIDATION_POLICY,
} from "@dohc/ydoc-projection/live-journal-validation";
import {
  cleanupLiveDeliveryFixtures,
  policy,
  registered,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import {
  createLiveRooms,
  LiveRoomBindingEndedError,
  LiveRoomPausedError,
  LiveRoomTerminalHostError,
  nextSave,
} from "./liveRoom.js";
import { createLiveRoomPauseRoutes } from "./liveRoomPauseRoutes.js";
import { openLiveRoomSaver } from "./relay.js";
import type { NamedFrameRoomHost } from "./namedLiveFrameHost.js";
import type { NamedFrameHostSession, NamedFrameSync } from "./namedLiveFrameSession.js";
import type { StorageContext } from "./storage/context.js";
import type { LiveRoomAuthority } from "./storage/types.js";
import { appendLiveRoomEdit, liveRoomEdits } from "./storage/liveRoomEdits.js";
import { liveRoomPaused, liveRoomPauses, pauseLiveRoom } from "./storage/liveRoomPauses.js";
import { markdownToYDoc } from "../../../packages/ydoc-projection/src/import-export.js";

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

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const hostEpoch = parseHostEpoch(1);
const ana: LiveAuthorSnapshot = [{ kind: "human", humanId: "ana", humanName: "Ana" }];
const ben: LiveAuthorSnapshot = [{ kind: "human", humanId: "ben", humanName: "Ben" }];
const olu: LiveAuthorSnapshot = [{ kind: "human", humanId: "olu", humanName: "Olu" }];
const owner: LiveRoomAuthority = {
  principalKind: "owner",
  principalId: "owner",
  grantId: null,
  grantGeneration: null,
};
/** The person the fixture's note is shared with for editing: their access, and their credit. */
const reader = { kind: "named", userId: "reader", grantId: "grant" } as const;
const readerAccess: LiveRoomAuthority = {
  principalKind: "named",
  principalId: "reader",
  grantId: "grant",
  grantGeneration: 4,
};
type Fixture = ReturnType<typeof registered>;

interface Engine {
  /** Waited on before each save is committed. */
  hold?: Promise<void>;
  /** The engine never answers a committed save. */
  silent?: boolean;
  /** The engine's next answers, each given instead of committing; then it commits. */
  answers?: (LiveUpdateRefusal | "retry")[];
  /** How many saves reached the engine. */
  saves?: number;
  /** Changes other writers made to the note, which the capture's feed brings in turn. */
  outside?: Uint8Array[];
  /** Ends the capture's current feed, as a capture that closes. */
  endFeed?: () => void;
  /** How many times a capture was opened. */
  opens?: number;
  /** The owner's capture can't be opened, as when the note's hosting ended. */
  unopened?: boolean;
  /** The owner's capture fails with a terminal host error (e.g. diverged store). */
  terminalHost?: boolean;
  /** How many times opening one failed. */
  tries?: number;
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
      engine.opens = (engine.opens ?? 0) + 1;
      const feed = new AbortController();
      engine.endFeed = () => feed.abort(new Error("Capture closed."));
      const ends = AbortSignal.any([opening, feed.signal]);
      return {
        binding: binding.binding,
        hostVector: Y.encodeStateVector(f.doc),
        // The note as saved: its baseline and every journal row.
        missingStateUpdate: Y.mergeUpdates([
          Y.encodeStateAsUpdate(f.doc),
          ...f.journalRows().journal.map((row) => new Uint8Array(row.update_bytes as Uint8Array)),
        ]),
        appliedThroughJournalCursor: 0,
        close() {},
        async nextApplied(signal) {
          const both = AbortSignal.any([ends, signal]);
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
    async submit(input, signal) {
      await engine.hold;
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
      if (engine.silent)
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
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

function rooms(
  f: Fixture,
  limits: {
    maxUpdateBytes?: number;
    saveTimeoutMs?: number;
    saveEveryMs?: number;
    pauseAfterMs?: number;
    maxNoteBytes?: number;
    policy?: typeof policy;
    /** The policy of the save's own check, if not `policy`. */
    check?: typeof policy;
    /** The storage the room reads, if not the note's. */
    storage?: Fixture["storage"];
  } = {},
  engine: Engine = {},
) {
  const check = createLiveMarkdownJournalValidator(limits.check ?? limits.policy ?? policy);
  const created = createLiveRooms({
    storage: limits.storage ?? f.storage,
    maxUpdateBytes: limits.maxUpdateBytes ?? 1 << 20,
    maxNoteBytes: limits.maxNoteBytes ?? 1 << 22,
    maxAppliedBytes: 1 << 20,
    policy: limits.policy ?? policy,
    validate: (input) => {
      engine.checks = (engine.checks ?? 0) + 1;
      return check(input);
    },
    // Tests save by leaving unless they set the timer.
    saveEveryMs: limits.saveEveryMs ?? 3_600_000,
    ...(limits.saveTimeoutMs ? { saveTimeoutMs: limits.saveTimeoutMs } : {}),
    ...(limits.pauseAfterMs === undefined ? {} : { pauseAfterMs: limits.pauseAfterMs }),
    log() {},
    openSaver: async () => {
      if (engine.terminalHost) {
        engine.tries = (engine.tries ?? 0) + 1;
        throw new LiveRoomTerminalHostError("The live editing copy diverged from the relay.");
      }
      if (!engine.unopened) return ownerCapture(f, engine);
      engine.tries = (engine.tries ?? 0) + 1;
      throw new Error("The owner's binding is not current.");
    },
  });
  rooms_.push(created);
  return created;
}

/** An editor's connection: a page's own Y.Doc behind its capture's access check. */
function editor(
  f: Fixture,
  room: ReturnType<typeof rooms>,
  sender: LiveAuthorSnapshot,
  authority: LiveRoomAuthority = owner,
) {
  const lifetime = new AbortController();
  const binding = f.storage.resolveCurrentLiveDocumentBinding({
    document: f.input.evidence.document,
    actor: f.actor,
  });
  if (binding.kind !== "current") throw new Error("Binding is not current.");
  /** Full reads of this editor's access, and whether it has ended, as a link session expiring. */
  const access = { reads: 0, ended: false };
  const inner = {
    hostEpoch,
    invalidated: lifetime.signal,
    assertCurrent() {
      lifetime.signal.throwIfAborted();
      access.reads += 1;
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
    /** Ends this editor's access as a write that changes it does: its capture closes at once. */
    end() {
      access.ended = true;
      lifetime.abort(new Error("Access ended."));
    },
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

const rowBytes = (row: Record<string, unknown>) => new Uint8Array(row.update_bytes as Uint8Array);

const liveRoomCopy = (f: Fixture, pauseId: string) =>
  new Uint8Array(
    (f.storage as StorageContext).db
      .prepare("SELECT copy_bytes FROM sync_relay_live_room_pauses WHERE pause_id=?")
      .get(pauseId)!.copy_bytes as Uint8Array,
  );
const unsaved = (f: Fixture) =>
  liveRoomEdits(f.storage as StorageContext, f.input.evidence.document);
const savedAuthors = (f: Fixture) =>
  f.journalRows().journal.map((row) => JSON.parse(String(row.author_snapshot_json)));

it("writes an edit down before answering, passes it on, and saves it under its sender", async () => {
  const f = note();
  const room = rooms(f);
  const a = editor(f, room, ana),
    b = editor(f, room, ben);
  await a.open();
  await b.open();
  const answer = await a.submit(a.change("title", "Lisbon"));
  expect(answer.result).toBe("success");
  const cursor = answer.result === "success" ? answer.ack.journalCursor : 0;
  expect(unsaved(f).map((edit) => [edit.position, edit.sender])).toEqual([[cursor, ana]]);
  expect(await b.next()).toBe(cursor);
  expect(b.doc.getMap("frontmatter").get("title")).toBe("Lisbon");
  expect(f.journalRows().journal).toEqual([]);

  a.session.close();
  b.session.close();
  await vi.waitFor(() => expect(unsaved(f)).toEqual([]));
  expect(savedAuthors(f)).toEqual([ana]);
});

it("saves one sender's edits under one access, and never joins two senders or two accesses", () => {
  const pages = new Map<string, Y.Doc>();
  let key = 0;
  const edit = (sender: LiveAuthorSnapshot, authority: LiveRoomAuthority = owner, size = 1) => {
    const page = pages.get(JSON.stringify(sender)) ?? new Y.Doc();
    pages.set(JSON.stringify(sender), page);
    const before = Y.encodeStateVector(page);
    page.getMap("frontmatter").set(`k${(key += 1)}`, "v".repeat(size));
    return { sender, authority, bytes: Y.encodeStateAsUpdate(page, before) };
  };
  const pair: LiveAuthorSnapshot = [
    ...ben,
    { kind: "agent", agentId: "helper", agentName: "Helper", onBehalfOf: "ben" },
  ] as LiveAuthorSnapshot;
  expect(nextSave([edit(pair), edit(pair)], 100)).toEqual([0, 1]);
  expect(nextSave([edit(pair), edit(ana)], 100)).toEqual([0]);
  expect(nextSave([edit(ana), edit(ana, readerAccess)], 100)).toEqual([0]);
  expect(nextSave([edit(ana), edit(ana, readerAccess), edit(ana)], 100)).toEqual([0]);
  expect(
    nextSave([edit(ana, readerAccess), edit(ana, { ...readerAccess, grantGeneration: 5 })], 100),
  ).toEqual([0]);
  const nobody: LiveAuthorSnapshot = [{ kind: "unattributed" }];
  expect(nextSave([edit(ana), edit(nobody), edit(ana)], 100)).toEqual([0, 2]);
  expect(nextSave([edit(nobody), edit(nobody)], 100)).toEqual([0, 1]);
  // A save stays under the largest update the engine passes on, whatever its first edit.
  expect(nextSave([edit(ana, undefined, 60), edit(ana, undefined, 60)], 100)).toEqual([0]);
  expect(nextSave([edit(ana, undefined, 160)], 100)).toEqual([0]);
});

it("stops handing others' edits to a reader whose access ended with time, within a second", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const f = note();
    const room = rooms(f);
    const a = editor(f, room, ana),
      b = editor(f, room, ben);
    await a.open();
    await b.open();
    await a.submit(a.change("title", "Lisbon"));
    await b.next();
    b.access.ended = true;
    // Its own edits are refused at once.
    expect((await b.submit(b.change("note", "late"))).result).toBe("refused");
    vi.setSystemTime(Date.now() + 1_000);
    await a.submit(a.change("place", "Porto"));
    await expect(b.next()).rejects.toThrow("Access ended.");
  } finally {
    vi.useRealTimers();
  }
});

const pauses = (f: Fixture) => liveRoomPauses(f.storage as StorageContext, "workspace");
const usage = (f: Fixture) =>
  Number(
    (f.storage as StorageContext).db
      .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id=?")
      .get("workspace")?.usage_bytes ?? 0,
  );

it("pauses a note whose save is refused for good: its copy holds every taken edit, its rows go, and every session ends", async () => {
  const f = note();
  const room = rooms(f, { saveEveryMs: 10 }, { answers: ["invalid-update"] });
  const a = editor(f, room, ana),
    b = editor(f, room, ben);
  await a.open();
  await b.open();
  expect((await a.submit(a.change("title", "Lisbon"))).result).toBe("success");
  await b.next();
  expect((await b.submit(b.change("place", "Porto"))).result).toBe("success");
  await vi.waitFor(() => expect(pauses(f)).toHaveLength(1));
  const [paused] = pauses(f);
  expect(paused).toMatchObject({ cause: "refused", refusal: "invalid-update", named: [ana, ben] });
  expect(unsaved(f)).toEqual([]);
  expect(f.journalRows().journal).toEqual([]);
  // The copy is the room's whole note as it was, with both edits.
  const copy = new Y.Doc();
  Y.applyUpdate(copy, liveRoomCopy(f, paused!.pauseId));
  expect(copy.getMap("frontmatter").toJSON()).toMatchObject({ title: "Lisbon", place: "Porto" });
  await expect(b.next()).rejects.toThrow(LiveRoomPausedError);
  await expect(a.submit(a.change("note", "late"))).rejects.toThrow();
  await expect(editor(f, room, olu).open()).rejects.toThrow(LiveRoomPausedError);
  expect(liveRoomPaused(f.storage as StorageContext, f.input.evidence.document)).toBe(true);
});

it("keeps a pause's copy until the owner's desktop records it written, and resumes only then", async () => {
  const f = note();
  const storage = f.storage as StorageContext;
  const before = usage(f);
  const copy = new Uint8Array([1, 2, 3, 4]);
  pauseLiveRoom(storage, {
    document: f.input.evidence.document,
    cause: "refused",
    refusal: "provenance-refused",
    named: [ben],
    copy,
    pausedAtMs: 1,
  });
  expect(usage(f)).toBeGreaterThan(before + copy.byteLength);
  const respond = createLiveRoomPauseRoutes(f.storage);
  const call = (
    method: string,
    pauseId?: string,
    action?: "copy" | "copy-written" | "resume",
    body?: unknown,
    owner = "owner",
    headers?: Record<string, string>,
  ) =>
    respond(
      new Request("https://relay.invalid/", {
        method,
        ...(headers ? { headers } : {}),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        route: "live-pauses",
        workspaceId: "workspace",
        ...(pauseId ? { pauseId } : {}),
        ...(action ? { action } : {}),
      },
      owner,
    );
  await expect(call("GET", undefined, undefined, undefined, "someone")).rejects.toMatchObject({
    code: "not_found",
  });
  const firstList = await call("GET");
  const listEtag = firstList.headers.get("etag");
  expect(listEtag).toMatch(/^"[0-9a-f]{64}"$/);
  expect(firstList.headers.get("cache-control")).toBe("private, no-store");
  // Strong and weak If-None-Match return 304; non-owner with matching ETag still fails closed.
  for (const tag of [listEtag!, `W/${listEtag!}`]) {
    const cached = await call("GET", undefined, undefined, undefined, "owner", {
      "if-none-match": tag,
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(listEtag);
    expect(await cached.text()).toBe("");
  }
  await expect(
    call("GET", undefined, undefined, undefined, "someone", { "if-none-match": listEtag! }),
  ).rejects.toMatchObject({ code: "not_found" });
  const listed = (await firstList.json()) as {
    pauses: { pauseId: string; copy: unknown }[];
  };
  const sha256 = hash(copy);
  expect(listed.pauses).toMatchObject([
    {
      path: f.input.evidence.currentPath,
      cause: "refused",
      named: [ben],
      copy: { sha256, byteLength: 4 },
    },
  ]);
  const { pauseId } = listed.pauses[0]!;
  expect(new Uint8Array(await (await call("GET", pauseId, "copy")).arrayBuffer())).toEqual(copy);
  await expect(call("POST", pauseId, "resume")).rejects.toMatchObject({
    code: "conflict",
    message: expect.stringContaining("copy"),
  });
  await expect(
    call("POST", pauseId, "copy-written", { sha256: "0".repeat(64) }),
  ).rejects.toMatchObject({ code: "conflict" });
  // Ownership that ends while the body is read, as when the owner's account is being deleted,
  // records nothing.
  let owned = true;
  const ending = createLiveRoomPauseRoutes(
    Object.assign(Object.create(f.storage), {
      workspaces: {
        ...f.storage.workspaces,
        isOwnedBy: (workspaceId: string, userId: string) =>
          owned && f.storage.workspaces.isOwnedBy(workspaceId, userId),
      },
    }),
  );
  const body = new ReadableStream(
    {
      pull(controller) {
        owned = false;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ sha256 })));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  await expect(
    ending(
      new Request("https://relay.invalid/", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
      { route: "live-pauses", workspaceId: "workspace", pauseId, action: "copy-written" },
      "owner",
    ),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(new Uint8Array(await (await call("GET", pauseId, "copy")).arrayBuffer())).toEqual(copy);
  expect((await call("POST", pauseId, "copy-written", { sha256 })).status).toBe(200);
  await expect(call("GET", pauseId, "copy")).rejects.toMatchObject({ code: "not_found" });
  expect(liveRoomPaused(storage, f.input.evidence.document)).toBe(true);
  expect((await call("POST", pauseId, "resume")).status).toBe(200);
  expect(liveRoomPaused(storage, f.input.evidence.document)).toBe(false);
  expect(pauses(f)).toEqual([]);
  expect(usage(f)).toBe(before);
  // After resume mutates the list, the old ETag no longer matches and returns 200 with a new ETag.
  const afterResume = await call("GET", undefined, undefined, undefined, "owner", {
    "if-none-match": listEtag!,
  });
  expect(afterResume.status).toBe(200);
  const afterEtag = afterResume.headers.get("etag");
  expect(afterEtag).toMatch(/^"[0-9a-f]{64}"$/);
  expect(afterEtag).not.toBe(listEtag);
  expect(await afterResume.json()).toEqual({ pauses: [] });
});

it("refuses an edit under an editor id tied to someone else and writes nothing", async () => {
  const f = note();
  const room = rooms(f);
  const a = editor(f, room, ana),
    b = editor(f, room, ben);
  await a.open();
  await b.open();
  expect((await a.submit(a.change("title", "Lisbon"))).result).toBe("success");
  await b.next();
  b.doc.clientID = a.doc.clientID;
  expect(await b.submit(b.change("title", "Porto"))).toEqual({
    result: "refused",
    reason: "provenance-refused",
  });
  expect(unsaved(f)).toHaveLength(1);
});

/** A room on a note of one paragraph of `letters` letters, with an editor who appends to it. */
async function paragraph(letters: number) {
  const seed = markdownToYDoc("x".repeat(letters));
  const f = note(Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const engine: Engine = {};
  const room = rooms(f, { policy: WORKER_LIVE_VALIDATION_POLICY, maxNoteBytes: 16 << 20 }, engine);
  const a = editor(f, room, ana);
  await a.open();
  const text = a.doc.getText("sequence");
  const append = (words: string) => {
    const before = Y.encodeStateVector(a.doc);
    text.insert(text.length, words);
    return a.submit(Y.encodeStateAsUpdate(a.doc, before));
  };
  return { f, room, engine, append };
}

// Proves the room's quick count leaves out no save's Markdown: a few letters can pass its limit.
it("refuses an edit that would put the note's Markdown past its limit, without a pause", async () => {
  const { f, room, append } = await paragraph(LIVE_MARKDOWN_MAX_BYTES - 16);
  expect((await append("yyyy")).result).toBe("success");
  expect(await append(" plus a few words")).toEqual({
    result: "refused",
    reason: "capacity-refused",
  });
  await room.close();
  expect(pauses(f)).toEqual([]);
  expect(f.journalRows().journal).toHaveLength(1);
}, 120_000);

it("takes letters typed into a note past 64 KiB, around a change from elsewhere, and saves them", async () => {
  const line = "The quick brown fox jumps over the lazy dog and keeps running along the river.";
  const large = markdownToYDoc(`${line}\n\n`.repeat(700), { clientID: 7 });
  const baseline = Y.encodeStateAsUpdate(large);
  large.destroy();
  expect(baseline.byteLength).toBeGreaterThan(64 * 1024);
  const f = note(baseline);
  const engine: Engine = { outside: [] };
  const room = rooms(f, {}, engine);
  const a = editor(f, room, ana);
  await a.open();
  const type = (page: Y.Doc, at: number, letters: string) => {
    const before = Y.encodeStateVector(page);
    page.getText("sequence").insert(at, letters);
    return Y.encodeStateAsUpdate(page, before);
  };
  for (let letter = 0; letter < 6; letter++)
    expect((await a.submit(type(a.doc, 5 + letter, "x"))).result).toBe("success");
  // Another writer's change reaches the room through the journal's feed, between two letters.
  const elsewhere = new Y.Doc();
  elsewhere.clientID = 12;
  Y.applyUpdate(elsewhere, baseline);
  const outside = type(elsewhere, 40, "from elsewhere ");
  expect(f.storage.commitLiveUpdateJournal(f.capture(outside, "elsewhere")).result).toMatchObject({
    kind: "accepted",
  });
  engine.outside!.push(outside);
  await a.next();
  expect(a.doc.getText("sequence").toString()).toContain("from elsewhere ");
  for (let letter = 0; letter < 6; letter++)
    expect((await a.submit(type(a.doc, 20 + letter, "y"))).result).toBe("success");
  // A deletion and a surrogate pair are taken too, and letters after them.
  const before = Y.encodeStateVector(a.doc);
  a.doc.getText("sequence").delete(60, 3);
  expect((await a.submit(Y.encodeStateAsUpdate(a.doc, before))).result).toBe("success");
  expect((await a.submit(type(a.doc, 70, "😀"))).result).toBe("success");
  expect((await a.submit(type(a.doc, 80, "z"))).result).toBe("success");
  // Every one fitted with room to spare, so the save's own check was never asked.
  expect(engine.checks ?? 0).toBe(0);
  a.session.close();
  await vi.waitFor(() => expect(unsaved(f)).toEqual([]));
  const saved = new Y.Doc();
  Y.applyUpdate(saved, baseline);
  for (const row of f.journalRows().journal) Y.applyUpdate(saved, rowBytes(row));
  expect(pauses(f)).toEqual([]);
  expect(saved.getText("sequence").toString()).toBe(a.doc.getText("sequence").toString());
  for (const doc of [saved, elsewhere]) doc.destroy();
}, 120_000);

it("leaves an item of no length out of the change it takes", async () => {
  const f = note();
  const room = rooms(f);
  const a = editor(f, room, ana);
  await a.open();
  let after = a.doc.getText("sequence")._start;
  while (after && !(after.content instanceof Y.ContentString)) after = after.right;
  const varUint = (value: number) => {
    const out: number[] = [];
    for (; value > 127; value = Math.floor(value / 128)) out.push(128 | (value % 128));
    return [...out, value];
  };
  // Two editors' items, highest editor first: a letter after the note's first, and letters of no
  // length under `sequence`. Yjs stores the second and moves no clock, so no change it gives the
  // room's copy would show it.
  const change = Uint8Array.from([
    2,
    ...[1, 99, 0, 0x84, ...varUint(after!.id.client), ...varUint(after!.id.clock), 1, 120],
    ...[1, 5, 0, 4, 1, 8, ...Buffer.from("sequence"), 0],
    0,
  ]);
  expect(Y.decodeUpdate(change).structs.map((struct) => struct.length)).toEqual([1, 0]);
  expect((await a.submit(change)).result).toBe("success");
  // The room keeps the part the note does not hold yet, which an item of no length is never in.
  expect(
    unsaved(f).map((edit) => Y.decodeUpdate(edit.updateBytes).structs.map((s) => s.length)),
  ).toEqual([[1]]);
  expect((await a.submit(a.change("title", "Lisbon"))).result).toBe("success");
  await room.close();
  expect(pauses(f)).toEqual([]);
});

// Proves the room counts the bytes of the rows its save reads, which can pass the note's own.
it("refuses an edit that would put the rows a save reads past the bytes a save may hold", async () => {
  const f = note();
  const first = rooms(f, { saveEveryMs: 1 });
  const a = editor(f, first, ana);
  await a.open();
  for (let index = 0; index < 20; index++) {
    expect((await a.submit(a.change("title", `Draft ${index}`))).result).toBe("success");
    await vi.waitFor(() => expect(unsaved(f)).toEqual([]), { interval: 1 });
  }
  await first.close();
  const rows = f
    .journalRows()
    .journal.reduce((sum, row) => sum + rowBytes(row).byteLength, f.input.baselineBytes.byteLength);
  const edit = a.change("title", "Final");
  expect(Y.encodeStateAsUpdate(a.doc).byteLength + edit.byteLength).toBeLessThan(rows);
  const room = rooms(f, { maxNoteBytes: rows });
  const b = editor(f, room, ana);
  await b.open();
  expect(await b.submit(edit)).toEqual({ result: "refused", reason: "capacity-refused" });
  await room.close();
  expect(pauses(f)).toEqual([]);
  expect(f.journalRows().journal).toHaveLength(20);
}, 120_000);

it("saves edits a stopped relay took before it takes a new one", async () => {
  const f = note();
  const first = rooms(f, {}, { answers: ["retry", "retry"] });
  const a = editor(f, first, ana);
  await a.open();
  expect((await a.submit(a.change("title", "Lisbon"))).result).toBe("success");
  await first.close();
  expect(unsaved(f)).toHaveLength(1);
  expect(f.journalRows().journal).toEqual([]);

  const again = editor(f, rooms(f), ben);
  await again.open();
  expect(unsaved(f)).toEqual([]);
  expect(savedAuthors(f)).toEqual([ana]);
  expect(again.doc.getMap("frontmatter").get("title")).toBe("Lisbon");
});

it("pauses at once when the owner moves or deletes the note's file, with every unsaved edit in the copy", async () => {
  // The note's file moves while Ana's edit waits to be saved.
  const f = note();
  const a = editor(f, rooms(f), ana);
  await a.open();
  expect((await a.submit(a.change("title", "Lisbon"))).result).toBe("success");
  f.moment(f.input, 1_000, { path: "docs/moved.md" });
  a.session.close();
  await vi.waitFor(() => expect(pauses(f)).toHaveLength(1));
  const [moved] = pauses(f);
  // The path is the one the owner's desktop knew, so it can write the copy next to it.
  expect(moved).toMatchObject({
    path: f.input.evidence.currentPath,
    cause: "refused",
    refusal: "stale-binding",
    named: [ana],
  });
  expect(unsaved(f)).toEqual([]);
  const copy = new Y.Doc();
  Y.applyUpdate(copy, liveRoomCopy(f, moved!.pauseId));
  expect(copy.getMap("frontmatter").get("title")).toBe("Lisbon");

  // The file is deleted while a stopped relay holds Ben's edit.
  const g = note();
  const first = rooms(g, {}, { answers: ["retry", "retry"] });
  const b = editor(g, first, ben);
  await b.open();
  expect((await b.submit(b.change("title", "Porto"))).result).toBe("success");
  await first.close();
  g.moment(g.input, 1_000, {
    path: null,
    content_kind: null,
    blob_sha256: null,
    byte_length: null,
  });
  rooms(g);
  await vi.waitFor(() => expect(pauses(g)).toHaveLength(1));
  expect(pauses(g)[0]).toMatchObject({
    path: g.input.evidence.currentPath,
    cause: "refused",
    refusal: "stale-binding",
    named: [ben],
  });
  expect(unsaved(g)).toEqual([]);
});

it("refuses a room save that leaves out someone whose edit it holds", () => {
  const f = note();
  const storage = f.storage as StorageContext;
  const document = f.input.evidence.document;
  const page = new Y.Doc();
  Y.applyUpdate(page, Y.encodeStateAsUpdate(f.doc));
  const before = Y.encodeStateVector(page);
  page.getMap("frontmatter").set("title", "Lisbon");
  const bytes = Y.encodeStateAsUpdate(page, before);
  expect(
    appendLiveRoomEdit(storage, {
      document,
      sender: ana,
      authority: owner,
      clients: [{ clientId: page.clientID, inNote: false }],
      updateBytes: bytes,
      receivedAtMs: 1,
    }).kind,
  ).toBe("written");
  const committed = vi.fn();
  expect(
    f.storage.commitLiveUpdateJournal({
      ...f.capture(bytes, "room-save"),
      room: { authors: ben, authority: owner, committed },
    }).result,
  ).toEqual({ kind: "refused", reason: "provenance-refused" });
  expect(committed).not.toHaveBeenCalled();
  expect(unsaved(f)).toHaveLength(1);
  // A browser's own submission cannot carry a room save.
  expect(
    f.storage.commitLiveUpdateJournal({
      ...f.capture(bytes, "named-save", reader),
      room: { authors: ana, authority: owner, committed },
    }).result,
  ).toEqual({ kind: "refused", reason: "authority-refused" });
});
it("holds new edits instead of pausing on prolonged transient save failures and auto-recovers when the host returns", async () => {
  const f = note();
  const engine: Engine = {
    answers: Array.from({ length: 20 }, () => "retry" as const),
  };
  const room = rooms(f, { saveEveryMs: 10, pauseAfterMs: 30 }, engine);
  const a = editor(f, room, ana),
    b = editor(f, room, ben);
  await a.open();
  await b.open();
  expect((await a.submit(a.change("title", "Lisbon"))).result).toBe("success");
  await b.next();

  // Wait for the first transient failure, then wait past pauseAfterMs from that failure.
  await vi.waitFor(() => expect(engine.saves ?? 0).toBeGreaterThanOrEqual(1), {
    timeout: 2_000,
    interval: 10,
  });
  const firstFailureSeenAt = Date.now();
  await vi.waitFor(
    () => {
      expect(engine.saves ?? 0).toBeGreaterThanOrEqual(2);
      expect(Date.now() - firstFailureSeenAt).toBeGreaterThanOrEqual(45);
    },
    { timeout: 2_000, interval: 10 },
  );
  // New edits are held with admission-unavailable instead of permanently pausing the note.
  const pendingEdit = b.change("place", "Porto");
  expect(await b.submit(pendingEdit)).toEqual({
    result: "retry",
    reason: "admission-unavailable",
  });
  expect(pauses(f)).toEqual([]);
  expect(liveRoomPaused(f.storage as StorageContext, f.input.evidence.document)).toBe(false);
  expect(unsaved(f)).toHaveLength(1);

  // Host recovers: queued edit drains to the journal and the held edit succeeds on retry.
  engine.answers = [];
  await vi.waitFor(() => expect(unsaved(f)).toEqual([]), { timeout: 5_000, interval: 10 });
  expect(savedAuthors(f)).toEqual([ana]);
  expect(pauses(f)).toEqual([]);
  expect((await b.submit(pendingEdit)).result).toBe("success");
  await room.close();
  expect(unsaved(f)).toEqual([]);
});

it("classifies diverged, ended-enrollment, and ended-lineage saver failures as terminal even when host control is closed", async () => {
  const f = note();
  const storage = f.storage as StorageContext;
  const document = f.input.evidence.document;
  const signal = new AbortController().signal;
  const baseDeps = {
    storage: f.storage,
    captureNative: async () => {
      throw new Error("should not capture");
    },
    bounds: {
      maxSubmissionBytes: 1 << 20,
      maxAppliedUpdateBytes: 1 << 20,
      maxAdmissionBytes: 1 << 22,
      maxSyncOutputBytes: 1 << 22,
      maxPendingBytes: 1 << 22,
    } as never,
    validate: createLiveMarkdownJournalValidator(policy),
  };

  // Seed workspace identity and an active enrollment, then close host control so
  // resolveCurrentLiveDocumentBinding returns `host-unavailable`.
  storage.db
    .prepare(
      "UPDATE sync_relay_workspaces SET replication_epoch='epoch-1', stream_identity='stream-1' WHERE workspace_id=?",
    )
    .run(document.workspaceId);
  storage.db
    .prepare(
      `INSERT INTO sync_relay_service_host_enrollments (
        workspace_id, object_id, path, owner_user_id, share_id, replication_epoch, stream_identity,
        owner_stop, enabled, retired, created_at_ms, updated_at_ms, host_drained_at_ms,
        owner_demand, demand_at_ms, accounted_bytes, generation, state, reason, cause, since_ms, changed_by
      ) VALUES (?, ?, ?, 'owner', NULL, 'epoch-1', 'stream-1', NULL, 1, 0, 1000, 1000, NULL, 1, 1000, 256, 1, 'live', NULL, NULL, 1000, 'person:owner')`,
    )
    .run(document.workspaceId, document.objectId, f.input.evidence.currentPath);
  storage.db
    .prepare(
      "UPDATE sync_relay_session_host_control SET admission_state='closed', registered_connection_id=NULL",
    )
    .run();

  // 1. Genuinely transient host close while enrollment is enabled and non-diverged -> plain Error.
  await expect(openLiveRoomSaver(baseDeps, document, signal)).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof LiveRoomTerminalHostError) &&
      !(err instanceof LiveRoomBindingEndedError),
  );

  // 2. Diverged store while host control is closed -> LiveRoomTerminalHostError (not transient!).
  await expect(
    openLiveRoomSaver(
      {
        ...baseDeps,
        selfHost: { diverged: () => true, blocked: () => undefined },
      },
      document,
      signal,
    ),
  ).rejects.toBeInstanceOf(LiveRoomTerminalHostError);

  // 3. Owner-paused / lapsed enrollment (`!serviceHostDocumentEnabled`) -> LiveRoomTerminalHostError.
  storage.db
    .prepare(
      "UPDATE sync_relay_service_host_enrollments SET owner_stop='pause', state='off', reason='paused' WHERE workspace_id=? AND object_id=?",
    )
    .run(document.workspaceId, document.objectId);
  await expect(openLiveRoomSaver(baseDeps, document, signal)).rejects.toBeInstanceOf(
    LiveRoomTerminalHostError,
  );

  // 4. Ended lineage while host control is closed -> LiveRoomBindingEndedError.
  storage.db
    .prepare(
      "UPDATE sync_relay_live_documents SET lineage_state='retired', admission_state='closed', retired_at_ms=2000 WHERE workspace_id=? AND object_id=?",
    )
    .run(document.workspaceId, document.objectId);
  await expect(openLiveRoomSaver(baseDeps, document, signal)).rejects.toBeInstanceOf(
    LiveRoomBindingEndedError,
  );
});
