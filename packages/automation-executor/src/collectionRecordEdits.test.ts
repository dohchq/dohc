import { mkdir, readFile, writeFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import type { ChangeAttributionWire } from "@dohc/workspace-engine-client";
import {
  AutomationCreationSkipped,
  actorOriginIdFor,
  createCollectionRecord,
  collectionRecordWrites,
  setCollectionRecordFields,
  type CollectionRecordEditContext,
  type RecordEditSession,
} from "./collectionRecordEdits";
import { DaemonRefusalError, YdocOwnerDraftPendingError } from "@dohc/workspace-engine-client";
import { derivedRecordId } from "./recordIds";
import { createTestScratch } from "./testScratch";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { newRun } from "./collectionAutomationRun";
import {
  undoCollectionAutomationRuns,
  type CollectionAutomationUndoDependencies,
} from "./collectionAutomationUndo";

const AGENT = {
  kind: "agent",
  agentId: "notes-agent",
  onBehalfOf: "local",
  depth: 0,
} as const;

const AUTOMATION = {
  kind: "automation",
  automationId: "collection:tasks#finished-date",
  onBehalfOf: "local",
  depth: 1,
  run: { claimId: "claim-7", automationName: "Stamp the finish date" },
} as const;

it("uses the engine journal to skip an Undo field after a crash and another Undo", async () => {
  const root = await createTestScratch("dohc-undo-journal-");
  const { session, log } = fakeSession();
  const context = contextFor(root, session);
  const key = "automation-undo/test-run";
  log.doc.getMap("frontmatter").set("status", "done");
  const input = {
    recordPath: "tasks/one.md",
    fields: { status: "todo" },
    expectedBefore: { status: "done" },
    author: { kind: "user", userId: "owner" } as const,
    idempotencyKeyPrefix: key,
    preserveCompletedFields: true,
  };
  const fail = vi
    .spyOn(session, "settleNow")
    .mockRejectedValueOnce(new Error("Interrupted after journal"));
  await expect(setCollectionRecordFields(context, input)).rejects.toThrow(
    "Interrupted after journal",
  );
  expect(log.doc.getMap("frontmatter").get("status")).toBe("todo");
  log.doc.getMap("frontmatter").set("status", "done");
  await expect(setCollectionRecordFields(context, input)).resolves.toMatchObject({
    replaced: {},
    kept: {},
  });
  expect(log.doc.getMap("frontmatter").get("status")).toBe("done");
  expect(log.journaled).toHaveLength(1);
  fail.mockRestore();
});

it("recovers Undo receipts through production record writes after receipt persistence fails", async () => {
  const root = await createTestScratch("dohc-undo-production-receipt-");
  const draft = {
    outboxId: "outbox",
    nativeHeadSequence: 3,
    relayDatabaseNamespace: "relay",
    revision: 1,
    acceptedCursor: 2,
    nativeUnsettled: false,
    pendingBytes: 10,
    state: "active" as const,
    binding: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "a".repeat(64),
      currentPath: "tasks/one.md",
      selectorPaths: ["tasks"],
      restoreFenceGeneration: 4,
    },
  };
  const { session, log } = fakeSession({ settleError: new YdocOwnerDraftPendingError(draft) });
  log.doc.getMap("frontmatter").set("status", "done");
  const writes = collectionRecordWrites(
    contextFor(root, session, {
      withAdapter: async (work) =>
        work({
          getCollectionRecord: async () => {
            throw Error("Not used");
          },
          sharedFileUpdateStates: async (candidates) => candidates.map(() => "pending"),
        }),
    }),
  );
  const parsed = parseAutomationsFile(
    "version: 1\nautomations:\n  - id: finish\n    name: Finish\n    when: record-added\n    do: [{set: {status: done}}]",
  );
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid")
    throw Error("No definition");
  const run = {
    ...newRun(
      { automationId: "collection:tasks#finish", claimId: "claim" },
      parsed.entries[0].automation,
      "hash-1",
      1,
    ),
    undo: "started" as const,
    undoScope: "production-receipt",
    applied: [
      {
        ordinal: 0,
        writes: [
          {
            kind: "field" as const,
            recordId: "record",
            path: "tasks/one.md",
            field: "status",
            before: "todo",
            after: "done",
          },
        ],
      },
    ],
  };
  let failed = false;
  const dependencies: CollectionAutomationUndoDependencies = {
    withRecordWrites: async (_signal, work) => work(writes),
    collectionPathOf: () => "tasks",
    trash: async () => {},
    withReads: async (work) =>
      work({
        getCollectionRecord: async () => ({
          collection: { path: "tasks", objectId: "tasks", status: "valid", reasons: [] },
          record: { id: "record", path: "tasks/one.md", conflicted: false, values: [] },
          history: [],
          nextBeforeHistoryId: null,
        }),
        queryCollectionRecords: async () => {
          throw Error("Not used");
        },
      }),
    recordReversal: async () => {
      if (!failed) {
        failed = true;
        throw Error("Receipt save failed");
      }
    },
  };
  await expect(
    undoCollectionAutomationRuns(dependencies, [run], new AbortController().signal),
  ).rejects.toThrow("Receipt save failed");
  const retry = await undoCollectionAutomationRuns(
    dependencies,
    [run],
    new AbortController().signal,
  );
  expect(retry.undoWrites).toMatchObject([
    { field: "status", draft: { appendKey: expect.stringMatching(/^automation-undo\//) } },
  ]);
  expect(retry.undoWrites[0]!.draft.appendKey).toBe(log.journaled[0]!.idempotencyKey);
  expect(log.journaled).toHaveLength(1);
});

interface FakeSessionLog {
  doc: Y.Doc;
  order: string[];
  journaled: Array<{
    actorOriginId?: string;
    attribution?: ChangeAttributionWire;
    idempotencyKey?: string;
  }>;
  updates: Uint8Array[];
}

function fakeSession(
  options: {
    journaledKeys?: Map<string, string>;
    settleError?: Error;
    onSettle?: () => Promise<void>;
    /** Runs just before each update's turn on the session chain, as a remote update would land. */
    beforeTurn?: (doc: Y.Doc) => void;
  } = {},
): {
  session: RecordEditSession;
  log: FakeSessionLog;
} {
  const doc = new Y.Doc();
  const log: FakeSessionLog = { doc, order: [], journaled: [], updates: [] };
  // The engine's rule (durable.rs): a key already journaled with other
  // update bytes refuses, so a re-run that reuses a key with a new update fails.
  const journaledKeys = options.journaledKeys ?? new Map<string, string>();
  // Local updates take turns on one chain, as the real session's do.
  let chain: Promise<unknown> = Promise.resolve();
  const session = {
    doc,
    get initialUpdate() {
      return Y.encodeStateAsUpdate(doc);
    },
    applyDecidedLocalUpdate(
      decide: (current: Y.Doc) => Uint8Array | null,
      onArmed?: () => void,
      applyOptions?: {
        actorOriginId?: string;
        attribution?: ChangeAttributionWire;
        idempotencyKey?: string;
      },
    ): Promise<boolean> {
      const turn = chain.then(() => {
        options.beforeTurn?.(doc);
        const update = decide(doc);
        if (update === null) return false;
        session.applyLocalUpdate(update, onArmed, applyOptions);
        return true;
      });
      chain = turn.catch(() => undefined);
      return turn;
    },
    applyLocalUpdate(
      update: Uint8Array,
      onArmed?: () => void,
      applyOptions?: {
        actorOriginId?: string;
        attribution?: ChangeAttributionWire;
        idempotencyKey?: string;
      },
    ) {
      const key = applyOptions?.idempotencyKey;
      const bytes = Buffer.from(update).toString("base64");
      if (key !== undefined && journaledKeys.has(key)) {
        if (journaledKeys.get(key) !== bytes) {
          onArmed?.();
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "idempotency-key-reuse-mismatch", retry: "no" },
            undefined,
          );
        }
        return;
      }
      if (key !== undefined) journaledKeys.set(key, bytes);
      // The real session journals the update and applies it to its doc.
      Y.applyUpdate(doc, update);
      log.order.push("apply");
      log.journaled.push({ ...applyOptions });
      log.updates.push(update);
      onArmed?.();
    },
    async settleNow() {
      await chain;
      log.order.push("settle");
      if (options.settleError) throw options.settleError;
      await options.onSettle?.();
      return { materialized: true };
    },
    async close() {
      log.order.push("close");
    },
  };
  return { session, log };
}

function contextFor(
  root: string,
  session: RecordEditSession,
  overrides: Partial<CollectionRecordEditContext> = {},
): CollectionRecordEditContext & {
  openedPaths: string[];
  createdFiles: Array<{ path: string; author: unknown }>;
} {
  const openedPaths: string[] = [];
  const createdFiles: Array<{ path: string; author: unknown }> = [];
  return {
    openedPaths,
    createdFiles,
    async openRecord(path) {
      openedPaths.push(path);
      return session;
    },
    async createFile(path, text, author) {
      createdFiles.push({ path, author });
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), text, { flag: "wx" });
      return path;
    },
    async readText(path) {
      return { text: await readFile(join(root, path), "utf8"), truncated: false };
    },
    withAdapter: async () => null,
    onRecordsChanged: () => () => undefined,
    signal: new AbortController().signal,
    ...overrides,
  };
}

it("refuses to set fields on a lossy note before any session opens", async () => {
  const root = await createTestScratch("dohc-record-lossy-");
  const text = "---\nstatus: open\n---\n\n1. Run this:\n\n   ![step](/docs/step.png)\n\n2. Done\n";
  await mkdir(join(root, "tasks"));
  await writeFile(join(root, "tasks", "a.md"), text);
  const { session, log } = fakeSession();
  const context = contextFor(root, session);
  await expect(
    setCollectionRecordFields(context, {
      recordPath: "tasks/a.md",
      fields: { status: "done" },
      author: AUTOMATION,
    }),
  ).rejects.toThrow(
    "dohc can't change tasks/a.md without also changing parts it can't show. Edit the file directly instead.",
  );
  expect(context.openedPaths).toEqual([]);
  expect(log.order).toEqual([]);
  expect(await readFile(join(root, "tasks", "a.md"), "utf8")).toBe(text);
});

/**
 * The engine side of a create: records it has adopted, keyed by id, and its
 * news of adopted records. A lookup of an id it has not adopted answers the
 * way collections.getRecord does.
 */
function fakeEngine() {
  const records = new Map<string, string>();
  const listeners = new Set<(paths: readonly string[] | null) => void>();
  const waitingForListener: Array<() => void> = [];
  const lookups: string[] = [];
  const waitingForLookups: Array<{ count: number; resolve: () => void }> = [];
  let refusal: Error | null = null;
  const overrides: Partial<CollectionRecordEditContext> = {
    withAdapter: async (work) =>
      await work({
        sharedFileUpdateStates: async (writes) => writes.map(() => "absent"),
        async getCollectionRecord({ collectionPath, recordId }) {
          lookups.push(recordId);
          for (const waiter of [...waitingForLookups]) {
            if (lookups.length < waiter.count) continue;
            waitingForLookups.splice(waitingForLookups.indexOf(waiter), 1);
            waiter.resolve();
          }
          if (refusal) throw refusal;
          const path = records.get(recordId);
          if (path === undefined) throw new Error("collection-record-not-found");
          return {
            collection: {
              path: collectionPath,
              objectId: "object-test",
              status: "valid",
              reasons: [],
            },
            record: { id: recordId, path, conflicted: false, values: [] },
            history: [],
            nextBeforeHistoryId: null,
          };
        },
      }),
    onRecordsChanged: (listener) => {
      listeners.add(listener);
      for (const resolve of waitingForListener.splice(0)) resolve();
      return () => listeners.delete(listener);
    },
  };
  return {
    overrides,
    records,
    lookups,
    listeners,
    listening(): Promise<void> {
      if (listeners.size > 0) return Promise.resolve();
      return new Promise((resolve) => waitingForListener.push(resolve));
    },
    lookupsReached(count: number): Promise<void> {
      if (lookups.length >= count) return Promise.resolve();
      return new Promise((resolve) => waitingForLookups.push({ count, resolve }));
    },
    refuseLookups(error: Error | null) {
      refusal = error;
    },
    announce(paths: readonly string[] | null) {
      for (const listener of [...listeners]) listener(paths);
    },
    async adopt(root: string, path: string): Promise<string> {
      const text = await readFile(join(root, path), "utf8");
      const recordId = /^---\nid: (rec_[a-z2-7]{26})\n---\n$/.exec(text)?.[1];
      if (!recordId) throw new Error(`Not a new record file: ${text}`);
      records.set(recordId, path);
      return recordId;
    },
    /**
     * Adopts the file at `path` under a new id, as the engine does when the
     * file's own id belongs to another record now or in history, and writes
     * that id back into the file.
     */
    async adoptUnderNewId(root: string, path: string, recordId: string) {
      await writeFile(join(root, path), `---\nid: ${recordId}\n---\n`);
      records.set(recordId, path);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("setCollectionRecordFields", () => {
  it("refuses NaN, anchor, tag, empty-key and alias property candidates before writing the file", async () => {
    for (const yaml of [
      "{status: draft, score: .nan}",
      "!custom &root {status: draft, score: .nan}",
      ": note\nstatus: draft\nscore: .nan",
      "status: &v .nan\nscore: {nested: [*v]}",
    ]) {
      const root = await createTestScratch("dohc-collection-edits-");
      const file = join(root, "one.md");
      const markdown = `---\n${yaml}\n---\n\nBody`;
      const original = Buffer.from(markdown);
      await writeFile(file, original);
      const { session, log } = fakeSession({
        onSettle: async () => {
          await writeFile(file, yDocToMarkdown(log.doc));
        },
      });
      const imported = markdownToYDoc(markdown);
      try {
        Y.applyUpdate(log.doc, Y.encodeStateAsUpdate(imported));
        const before = Y.encodeStateAsUpdate(log.doc);
        await expect(
          setCollectionRecordFields(contextFor(root, session), {
            recordPath: "one.md",
            fields: { status: "done" },
            author: AGENT,
          }),
        ).rejects.toThrow("without rewriting the others");
        expect(log.order).toEqual(["close"]);
        expect(log.journaled).toEqual([]);
        expect(Y.encodeStateAsUpdate(log.doc)).toEqual(before);
        expect(await readFile(file)).toEqual(original);
      } finally {
        imported.destroy();
        log.doc.destroy();
      }
    }
  });

  it("journals each field as its own update with the agent's actor origin, settles once, then releases", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session, log } = fakeSession();
    const context = contextFor(root, session);

    await expect(
      setCollectionRecordFields(context, {
        recordPath: "tasks/one.md",
        fields: { status: "done", estimate: 3 },
        author: AGENT,
      }),
    ).resolves.toEqual({
      path: "tasks/one.md",
      replaced: { status: null, estimate: null },
      kept: {},
    });

    expect(context.openedPaths).toEqual(["tasks/one.md"]);
    expect(log.order).toEqual(["apply", "apply", "settle", "close"]);
    const journaled = {
      actorOriginId: "notes-agent",
      attribution: { actorKind: "agent", onBehalfOf: "local", depth: 0 },
    };
    expect(log.journaled).toEqual([journaled, journaled]);
    const frontmatter = log.doc.getMap("frontmatter");
    expect(frontmatter.get("status")).toBe("done");
    expect(frontmatter.get("estimate")).toBe(3);
  });

  it("records an automation author under its subscription id with its depth, run, and claim key", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session, log } = fakeSession();

    await setCollectionRecordFields(contextFor(root, session), {
      recordPath: "tasks/one.md",
      fields: { status: "done" },
      author: AUTOMATION,
      idempotencyKeyPrefix: "claim-7/1/0",
    });

    // The actor origin IS the engine subscription id, so the engine's
    // self-skip guard binds (lane 2), and the wire key is the claim's.
    expect(log.journaled).toEqual([
      {
        actorOriginId: AUTOMATION.automationId,
        attribution: {
          actorKind: "automation",
          onBehalfOf: "local",
          depth: 1,
          run: { claimId: "claim-7", automationName: "Stamp the finish date" },
        },
        idempotencyKey: "claim-7/1/0/status",
      },
    ]);
    expect(actorOriginIdFor(AUTOMATION)).toBe(AUTOMATION.automationId);
  });

  it("keeps a field named __proto__ in the replaced values", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session, log } = fakeSession();
    log.doc.getMap("frontmatter").set("__proto__", "old");
    const fields = JSON.parse('{"__proto__": "new"}') as Record<string, unknown>;

    const result = await setCollectionRecordFields(contextFor(root, session), {
      recordPath: "tasks/one.md",
      fields,
      author: AGENT,
    });

    expect(Object.keys(result.replaced)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(result.replaced, "__proto__")?.value).toBe("old");
    expect(log.doc.getMap("frontmatter").get("__proto__")).toBe("new");
  });

  it("writes a field still at its expected value, and keeps one someone changed since", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session, log } = fakeSession();
    const frontmatter = log.doc.getMap("frontmatter");
    // An earlier attempt landed Count; someone then changed Owner by hand.
    frontmatter.set("Count", 3);
    frontmatter.set("Owner", "ana");

    await expect(
      setCollectionRecordFields(contextFor(root, session), {
        recordPath: "tasks/one.md",
        fields: { Count: 3, Owner: "bob", Due: "2026-09-30" },
        author: AUTOMATION,
        idempotencyKeyPrefix: "claim-7/hash/0/rec_one",
        expectedBefore: { Count: 2, Owner: null, Due: null },
      }),
    ).resolves.toEqual({
      path: "tasks/one.md",
      replaced: { Due: null },
      kept: { Owner: "ana" },
    });
    expect(log.journaled.map((entry) => entry.idempotencyKey)).toEqual([
      "claim-7/hash/0/rec_one/Due",
    ]);
    expect(frontmatter.toJSON()).toEqual({ Count: 3, Owner: "ana", Due: "2026-09-30" });
  });

  it("still rejects reused keys for ordinary field edits", async () => {
    const root = await createTestScratch("dohc-record-key-reuse-");
    const { session, log } = fakeSession();
    const context = contextFor(root, session);
    const input = {
      recordPath: "tasks/one.md",
      fields: { status: "open" },
      author: AGENT,
      idempotencyKeyPrefix: "edit",
    };
    await setCollectionRecordFields(context, input);
    log.doc.getMap("frontmatter").delete("status");
    await expect(setCollectionRecordFields(context, input)).rejects.toThrow(
      "idempotency-key-reuse-mismatch",
    );
    expect(log.doc.getMap("frontmatter").has("status")).toBe(false);
    expect(log.journaled).toHaveLength(1);
  });

  it("refuses the engine-owned id field, empty fields, and non-record paths without opening a session", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session } = fakeSession();
    const context = contextFor(root, session);

    await expect(
      setCollectionRecordFields(context, {
        recordPath: "tasks/one.md",
        fields: { id: "forged" },
        author: AGENT,
      }),
    ).rejects.toThrow(/"id" field is engine-owned/);
    await expect(
      setCollectionRecordFields(context, {
        recordPath: "tasks/one.md",
        fields: {},
        author: AGENT,
      }),
    ).rejects.toThrow(/at least one field/i);
    await expect(
      setCollectionRecordFields(context, {
        recordPath: "tasks/data.bin",
        fields: { status: "done" },
        author: AGENT,
      }),
    ).rejects.toThrow(/not a collection record path/i);
    await expect(
      setCollectionRecordFields(context, {
        recordPath: "tasks/one.md",
        fields: { status: () => "done" },
        author: AGENT,
      }),
    ).rejects.toThrow(/must be a JSON value/i);
    expect(context.openedPaths).toEqual([]);
  });
});

describe("createCollectionRecord", () => {
  it("writes the file with a new record id, finishes on the engine's announcement, and seeds fields", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const root = await createTestScratch("dohc-collection-edits-");
    const { session, log } = fakeSession();
    const engine = fakeEngine();

    const created = createCollectionRecord(contextFor(root, session, engine.overrides), {
      collectionPath: "tasks",
      name: "two",
      fields: { status: "open" },
      author: AGENT,
    });

    // One lookup when the wait starts. Another record's announcement looks
    // nothing up, and this record's needs no timer to pass.
    await engine.lookupsReached(1);
    engine.announce(["tasks/other.md"]);
    expect(engine.lookups).toHaveLength(1);

    const recordId = await engine.adopt(root, "tasks/two.md");
    engine.announce(["tasks/two.md"]);
    await expect(created).resolves.toEqual({ path: "tasks/two.md", recordId });
    expect(engine.lookups).toEqual([recordId, recordId]);
    expect(engine.listeners.size).toBe(0);

    expect(log.journaled).toEqual([
      {
        actorOriginId: "notes-agent",
        attribution: { actorKind: "agent", onBehalfOf: "local", depth: 0 },
        idempotencyKey: `create-record/${recordId}/status`,
      },
    ]);
    expect(log.doc.getMap("frontmatter").get("status")).toBe("open");
  });

  it("finishes soon after the engine adopts a record it never announces", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const root = await createTestScratch("dohc-collection-edits-");
    const { session } = fakeSession();
    const engine = fakeEngine();

    const created = createCollectionRecord(contextFor(root, session, engine.overrides), {
      collectionPath: "tasks",
      name: "two",
      author: AGENT,
    });
    await engine.lookupsReached(1);
    const recordId = await engine.adopt(root, "tasks/two.md");

    // The wait holds two timers: its deadline and the next look.
    while (vi.getTimerCount() < 2) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(500);
    await engine.lookupsReached(2);
    await expect(created).resolves.toEqual({ path: "tasks/two.md", recordId });
    expect(engine.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up at the deadline on a record the engine never adopts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const root = await createTestScratch("dohc-collection-edits-");
    const { session } = fakeSession();
    const engine = fakeEngine();
    const settled = vi.fn();

    const created = createCollectionRecord(contextFor(root, session, engine.overrides), {
      collectionPath: "tasks",
      name: "two",
      author: AGENT,
    });
    created.then(settled, settled);
    for (let elapsed = 0; elapsed < 15_000; elapsed += 500) {
      expect(settled).not.toHaveBeenCalled();
      while (vi.getTimerCount() < 2) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(500);
    }
    await expect(created).resolves.toMatchObject({ kind: "partial", failedStage: "index" });
    expect(engine.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses a taken name and never writes into the other record", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session } = fakeSession();
    const engine = fakeEngine();
    const context = contextFor(root, session, engine.overrides);
    const other = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nstatus: done\n---\nNotes\n";
    await mkdir(join(root, "tasks"));
    await writeFile(join(root, "tasks", "two.md"), other);
    await mkdir(join(root, "tasks", "folder.md"));

    for (const name of ["two", "folder"])
      await expect(
        createCollectionRecord(context, {
          collectionPath: "tasks",
          name,
          fields: { status: "open" },
          author: AGENT,
        }),
      ).rejects.toMatchObject({
        code: "EEXIST",
        message: `tasks/${name}.md already exists. Choose another record name.`,
      });
    await expect(
      createCollectionRecord(context, {
        collectionPath: "tasks",
        name: "two",
        fields: { status: "open" },
        author: AUTOMATION,
        recordId: derivedRecordId("claim-7/0"),
      }),
    ).rejects.toThrow("tasks/two.md already exists. Choose another record name.");

    await expect(readFile(join(root, "tasks", "two.md"), "utf8")).resolves.toBe(other);
    expect(context.openedPaths).toEqual([]);
    expect(engine.listeners.size).toBe(0);
  });

  it("does not call a name taken when the folder refuses every name", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session } = fakeSession();
    const context = contextFor(root, session, fakeEngine().overrides);
    const refused = new VersionedTextStoreError("target-path-exists", "tasks/two.md exists");
    vi.spyOn(context, "createFile").mockRejectedValue(refused);

    await expect(
      createCollectionRecord(context, { collectionPath: "tasks", name: "two", author: AGENT }),
    ).rejects.toBe(refused);
  });

  it("keeps a late read from the old workspace out of the next workspace's creation", async () => {
    const oldRoot = await createTestScratch("dohc-record-old-workspace-");
    const { session: oldSession, log: oldLog } = fakeSession();
    const oldEngine = fakeEngine();
    const controller = new AbortController();
    const oldContext = contextFor(oldRoot, oldSession, {
      ...oldEngine.overrides,
      signal: controller.signal,
    });
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<{ text: string; truncated: boolean }>();
    vi.spyOn(oldContext, "readText").mockImplementationOnce(() => {
      started.resolve();
      return held.promise;
    });
    const oldCreation = createCollectionRecord(oldContext, {
      collectionPath: "tasks",
      name: "two",
      fields: { status: "old" },
      author: AGENT,
    });
    await started.promise;
    controller.abort();
    expect(await oldCreation).toMatchObject({ kind: "partial", failedStage: "index" });

    const nextRoot = await createTestScratch("dohc-record-next-workspace-");
    const { session: nextSession, log: nextLog } = fakeSession();
    const nextEngine = fakeEngine();
    const nextContext = contextFor(nextRoot, nextSession, nextEngine.overrides);
    const nextCreation = createCollectionRecord(nextContext, {
      collectionPath: "tasks",
      name: "two",
      fields: { status: "next" },
      author: AGENT,
    });
    await nextEngine.listening();
    const oldId = await oldEngine.adopt(oldRoot, "tasks/two.md");
    held.resolve(await oldContext.readText("tasks/two.md"));
    oldEngine.announce(null);
    const nextId = await nextEngine.adopt(nextRoot, "tasks/two.md");
    nextEngine.announce(null);
    expect(await nextCreation).toEqual({ path: "tasks/two.md", recordId: nextId });
    expect(nextId).not.toBe(oldId);
    expect(oldContext.openedPaths).toEqual([]);
    expect(oldLog.updates).toEqual([]);
    expect(oldEngine.lookups).toEqual([]);
    expect(nextLog.doc.getMap("frontmatter").get("status")).toBe("next");
  });

  it("refuses a bad record name or id and an aborted surface before writing", async () => {
    const root = await createTestScratch("dohc-collection-edits-");
    const { session } = fakeSession();
    const aborted = new AbortController();
    aborted.abort();

    await expect(
      createCollectionRecord(contextFor(root, session), {
        collectionPath: "tasks",
        name: "no/separators",
        author: AGENT,
      }),
    ).rejects.toThrow(/plain file name/i);
    await expect(
      createCollectionRecord(contextFor(root, session), {
        collectionPath: "tasks",
        name: "two",
        author: AGENT,
        recordId: "rec_TOO_SHORT",
      }),
    ).rejects.toThrow(/Record id must be "rec_"/);
    await expect(
      createCollectionRecord(contextFor(root, session, { signal: aborted.signal }), {
        collectionPath: "tasks",
        name: "two",
        author: AGENT,
      }),
    ).rejects.toThrow(/no longer active/i);
    await expect(readFile(join(root, "tasks", "two.md"), "utf8")).rejects.toThrow(/ENOENT/);
  });
});

describe("partial record retry", () => {
  it("preserves a person's later edit after seeding lands but settlement fails", async () => {
    const root = await createTestScratch("dohc-record-later-edit-");
    const { session, log } = fakeSession();
    const engine = fakeEngine();
    const context = contextFor(root, session, engine.overrides);
    const input = {
      collectionPath: "tasks",
      name: "retry",
      fields: { status: "open" },
      author: AGENT,
    };
    vi.spyOn(session, "settleNow").mockRejectedValueOnce(new Error("settle refused"));
    const first = createCollectionRecord(context, input);
    await engine.listening();
    const recordId = await engine.adopt(root, "tasks/retry.md");
    engine.announce(["tasks/retry.md"]);
    const partial = await first;
    expect(partial).toMatchObject({ kind: "partial", failedStage: "settle", retry: { recordId } });
    if (!("kind" in partial)) throw Error("expected partial");
    expect(log.doc.getMap("frontmatter").get("status")).toBe("open");

    // A fresh session models a retry after the original caller has gone away.
    const resumed = fakeSession();
    Y.applyUpdate(resumed.log.doc, Y.encodeStateAsUpdate(log.doc));
    resumed.log.doc.getMap("frontmatter").set("status", "done");
    await expect(
      createCollectionRecord(contextFor(root, resumed.session, engine.overrides), {
        ...input,
        recordId: partial.retry.recordId,
      }),
    ).resolves.toEqual({ path: "tasks/retry.md", recordId, kept: { status: "done" } });
    expect(resumed.log.doc.getMap("frontmatter").get("status")).toBe("done");
    expect(resumed.log.journaled).toEqual([]);
    expect(log.journaled[0]?.idempotencyKey).toBe(`create-record/${recordId}/status`);
    expect(await readdir(join(root, "tasks"))).toEqual(["retry.md"]);
  });

  it("refuses a retry ID belonging to a different path for humans and agents", async () => {
    const root = await createTestScratch("dohc-record-path-");
    const { session, log } = fakeSession();
    const engine = fakeEngine();
    const recordId = derivedRecordId("other");
    engine.records.set(recordId, "tasks/other.md");
    await expect(
      createCollectionRecord(contextFor(root, session, engine.overrides), {
        collectionPath: "tasks",
        name: "new",
        fields: { status: "open" },
        recordId,
        author: AGENT,
      }),
    ).rejects.toThrow("belongs to another path");
    expect(log.updates).toEqual([]);
  });
});

it.each(
  ["deleted", "renamed", "replaced"].flatMap((state) => [
    { state, fields: undefined },
    { state, fields: { status: "done" } },
  ]),
)(
  "skips an automation replay with a stale binding after the file was $state ($fields)",
  async ({ state, fields }) => {
    const root = await createTestScratch("dohc-stale-record-");
    const { session, log } = fakeSession();
    const engine = fakeEngine();
    const context = contextFor(root, session, engine.overrides);
    const recordId = derivedRecordId("stale");
    await mkdir(join(root, "tasks"));
    await writeFile(join(root, "tasks", "two.md"), `---\nid: ${recordId}\n---\n`);
    await engine.adopt(root, "tasks/two.md");
    if (state === "renamed")
      await rename(join(root, "tasks", "two.md"), join(root, "tasks", "moved.md"));
    else await unlink(join(root, "tasks", "two.md"));
    const other = `---\nid: ${derivedRecordId("other")}\n---\n`;
    if (state === "replaced") await writeFile(join(root, "tasks", "two.md"), other);

    // No reconciliation: the engine still answers the old path for this id.
    await expect(
      createCollectionRecord(context, {
        collectionPath: "tasks",
        name: "two",
        recordId,
        author: AUTOMATION,
        fields,
      }),
    ).rejects.toBeInstanceOf(AutomationCreationSkipped);
    expect(context.openedPaths).toEqual([]);
    expect(context.createdFiles).toEqual([]);
    expect(log.updates).toEqual([]);
    if (state === "replaced")
      expect(await readFile(join(root, "tasks", "two.md"), "utf8")).toBe(other);
  },
);

it("continues an automation replay when the bound file still has the requested id", async () => {
  const root = await createTestScratch("dohc-live-record-replay-");
  const { session, log } = fakeSession();
  const engine = fakeEngine();
  const recordId = derivedRecordId("live");
  await mkdir(join(root, "tasks"));
  await writeFile(join(root, "tasks", "two.md"), `---\nid: ${recordId}\n---\n`);
  await engine.adopt(root, "tasks/two.md");
  const context = contextFor(root, session, engine.overrides);
  const read = vi.spyOn(context, "readText");
  await expect(
    createCollectionRecord(context, {
      collectionPath: "tasks",
      name: "two",
      recordId,
      author: AUTOMATION,
      fields: { status: "done" },
    }),
  ).resolves.toEqual({ path: "tasks/two.md", recordId });
  // Once for its id, and once to check it is not a lossy note before its fields are set.
  expect(read.mock.calls).toEqual([["tasks/two.md"], ["tasks/two.md"]]);
  expect(context.createdFiles).toEqual([]);
  expect(context.openedPaths).toEqual(["tasks/two.md"]);
  expect(log.doc.getMap("frontmatter").get("status")).toBe("done");
});
