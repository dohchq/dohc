import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import * as Y from "yjs";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import type { CollectionQueryFilter, CollectionRecord } from "@dohc/workspace-contracts/collection";
import type { AutomationClaim, ChangeAttributionWire } from "@dohc/workspace-engine-client";
import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { collectionRecordWrites } from "@dohc/automation-executor/collection-record-edits";
import {
  desktopRecordEditContext,
  type DesktopRecordEditHost,
} from "../workspaces/desktopRecordEdits";
import { createTestScratch } from "../workspaces/testTemp";

import {
  createAutomationFormulaEvaluator,
  type AutomationFormulaEvaluator,
} from "@dohc/automation-executor/automation-evaluator-host";
import { type ReachRoster, type RosterGrant } from "@dohc/automation-executor/automation-reach";
import {
  createAutomationRunStore,
  type AutomationRunStore,
} from "@dohc/automation-executor/automation-run-store";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";
import { localAutomationStoreFolder } from "./localAutomationStore";

import { AUTOMATION_SWITCHED_OFF_BODY } from "@dohc/automation-executor/automation-failed-notice";
import {
  CollectionAutomations,
  TIMEOUTS_BEFORE_SWITCH_OFF,
  UNREADABLE_REACH,
  type AutomationFailureReport,
  type AutomationSwitchedOff,
  type CollectionAutomationEngine,
  type CollectionAutomationsOptions,
} from "@dohc/automation-executor/collection-automations";
import {
  UNFINISHED_UNDO_ERROR,
  UNREADABLE_RUN_ERROR,
} from "@dohc/automation-executor/collection-automation-run";
import {
  chatDirectoryOf,
  type AutomationChatMessage,
} from "@dohc/automation-executor/automation-chat";

type RecordChange = Exclude<AutomationClaim["change"], { kind: "message" }>;

// The executor against an in-memory engine and record store: claims, record
// documents with the engine's idempotency rule, and files adopted as records.
// Formulas run in the real evaluator.

const localState = fakeLocalStateOpens();
const sharedEvaluator = createAutomationFormulaEvaluator();
afterAll(() => sharedEvaluator.close());
const evaluator = sharedEvaluator.forWorkspace("workspace");

const OWNER: ReachRoster = { kind: "owner", ownerUserId: "user-owner", grants: [] };
const editor = (email: string, paths: string[]): RosterGrant => ({
  grantId: `grant-${email}`,
  recipientUserId: `user-${email}`,
  recipientEmail: email,
  files: { paths, versionId: null, access: "edit" },
  chat: null,
});

interface FakeRecord {
  id: string;
  path: string;
  collection: string;
  doc: Y.Doc;
  conflicted?: boolean;
}

// Every field these tests name. A field a Collection lacks keeps its
// automation off, so each test Collection defines them all.
const FIELDS = ["Status", "Count", "Note", "Title", "Seen", "Amount", "Total"];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function world(options: {
  collections?: string[];
  automations: Record<string, string>;
  evaluator?: AutomationFormulaEvaluator;
  /** Who may run a failed press again. Everyone, unless a test says otherwise. */
  mayRetryPress?: (pressedBy: string | null) => Promise<boolean>;
}) {
  const root = await createTestScratch("dohc-collection-automations-");
  // Each Collection's path, with the object id of its collection.yaml, which
  // a move keeps. A test Collection's id is its first path's name, so the
  // automation ids the tests name read as "collection:Tasks#bump".
  const collections = new Map(
    (options.collections ?? ["Tasks"]).map((path) => [path, path.replaceAll("/", "-")]),
  );
  for (const collection of collections.keys()) {
    await mkdir(join(root, collection), { recursive: true });
    const file = parseAutomationsFile(
      `version: 1\nautomations:\n${options.automations[collection] ?? ""}`,
    );
    const buttonFields =
      file.status === "read"
        ? new Set(
            file.entries.flatMap((entry) =>
              entry.status === "valid" && entry.automation.when.kind === "button"
                ? [entry.automation.when.field]
                : [],
            ),
          )
        : new Set<string>();
    const schema = `fields:\n${[...new Set([...FIELDS, ...buttonFields])].map((field) => `  ${field}:\n    type: ${buttonFields.has(field) ? "button" : "text"}\n`).join("")}`;
    await writeFile(join(root, collection, "collection.yaml"), schema);
  }
  const summaryOf = (path: string) => ({
    path,
    objectId: collections.get(path) ?? "object-gone",
    status: "valid" as const,
    reasons: [],
  });
  const writeAutomations = async (collection: string, body: string) =>
    await writeFile(
      join(root, collection, "automations.yaml"),
      `version: 1\nautomations:\n${body}`,
    );
  for (const [collection, body] of Object.entries(options.automations))
    await writeAutomations(collection, body);

  const records = new Map<string, FakeRecord>();
  let claimCount = 0;
  const journal = new Map<string, string>();
  const journaled: Array<{
    path: string;
    field?: string;
    idempotencyKey?: string;
    actorOriginId?: string;
    attribution?: ChangeAttributionWire;
  }> = [];
  const claims = new Map<string, AutomationClaim>();
  const pending: AutomationClaim[] = [];
  const presses = new Map<string, string>();
  const pressEvents: unknown[] = [];
  const settleListeners = new Set<(paths: readonly string[] | null) => void>();
  const waiters = new Set<() => void>();
  const events: string[] = [];
  // Messages the automations wrote, once per effect as the engine keeps them.
  const messages: AutomationChatMessage[] = [];
  // Each count fails that many of the next calls.
  const failures = { authoredWrite: 0, openSession: 0 };
  let automationsChanged = 0;
  const wake = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const until = (condition: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (condition()) {
          waiters.delete(check);
          resolve();
        }
      };
      waiters.add(check);
      check();
    });

  const fieldsOf = (record: FakeRecord) =>
    record.doc.getMap("frontmatter").toJSON() as Record<string, unknown>;
  const collectionRecord = (record: FakeRecord): CollectionRecord => ({
    id: record.id,
    path: record.path,
    conflicted: record.conflicted ?? false,
    values: Object.entries(fieldsOf(record)).map(([field, value]) => ({
      field,
      value: value as CollectionRecord["values"][number]["value"],
      validation: { status: "valid" },
      resolvedRelations: [],
    })),
  });
  const matches = (record: FakeRecord, filter: CollectionQueryFilter | undefined) => {
    if (!filter) return true;
    const value = fieldsOf(record)[filter.field];
    return filter.operator === "equals"
      ? JSON.stringify(value) === JSON.stringify(filter.value)
      : Array.isArray(value)
        ? value.includes(filter.value)
        : String(value ?? "").includes(String(filter.value));
  };
  const addRecord = (collection: string, name: string, fields: Record<string, unknown>) => {
    const id = `rec_${createHash("sha256")
      .update(`${collection}/${name}`)
      .digest("hex")
      .slice(0, 26)
      .replace(/[01890]/g, "a")}`;
    const doc = new Y.Doc();
    for (const [field, value] of Object.entries(fields))
      doc.getMap("frontmatter").set(field, value);
    const record: FakeRecord = { id, path: `${collection}/${name}.md`, collection, doc };
    records.set(id, record);
    return record;
  };

  const engine: CollectionAutomationEngine = {
    makeAutomationWritesDurable: async () => {},
    sharedFileUpdateStates: async (writes) => writes.map(() => "settled"),
    workspaceId: "ws",
    listVersions: async () => [{ id: "main" }],
    // A path the version does not hold reads as null, as the engine answers.
    readTextFile: async ({ path }) => {
      try {
        return {
          text: await readFile(join(root, path), "utf8"),
          contentKind: "text",
          objectId: collections.get(dirname(path).replaceAll("\\", "/")) ?? path,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    // Every file under the workspace folder, as the engine lists text files.
    listTextFileMetadata: async () =>
      (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => ({
          path: relative(root, join(entry.parentPath, entry.name)).split("\\").join("/"),
          objectId:
            collections.get(relative(root, entry.parentPath).split("\\").join("/")) ?? entry.name,
        })),
    listCollections: async () => ({ collections: [...collections.keys()].map(summaryOf) }),
    getCollectionRecord: async ({ collectionPath, recordId }) => {
      const record = records.get(recordId);
      if (!record || record.collection !== collectionPath)
        throw new Error("collection-record-not-found");
      return {
        collection: summaryOf(collectionPath),
        record: collectionRecord(record),
        history: [],
        nextBeforeHistoryId: null,
      };
    },
    queryCollectionRecords: async ({ collectionPath, filter, limit }) => {
      const matching = [...records.values()].filter(
        (record) => record.collection === collectionPath && matches(record, filter),
      );
      const page = matching.slice(0, limit);
      const last = page.at(-1);
      return {
        collection: summaryOf(collectionPath),
        records: page.map(collectionRecord),
        groups: null,
        nextCursor:
          matching.length > page.length && last
            ? { sortValues: [], recordPath: last.path, recordId: last.id }
            : null,
      };
    },
    subscribeAutomation: async () => ({ subscribed: true }),
    unsubscribeAutomation: async () => ({ unsubscribed: true }),
    // No automation here waits on a Group.
    releaseAutomationGroups: async () => ({
      watchedGeneration: 0,
      handover: { floorMs: 0, automations: [] },
    }),
    watchAutomationGroups: async () => ({ needsHandover: false }),
    claimNextAutomation: async () => {
      // As the engine does, it serves only a claim still pending, never one inserted failed.
      while (pending[0] !== undefined && pending[0].state !== "pending") pending.shift();
      const claim = pending.shift() ?? null;
      if (claim) {
        claim.state = "running";
        claim.attempts += 1;
      }
      return claim ? structuredClone(claim) : null;
    },
    settleAutomationClaim: async ({ claimId, state, error }) => {
      const claim = claims.get(claimId)!;
      claim.state = state;
      claim.updatedAtMs = ++updates;
      if (error === undefined) delete claim.error;
      else claim.error = error;
      events.push(`settled ${state}`);
      wake();
      return claim;
    },
    retryAutomationClaim: async ({ claimId }) => {
      const claim = claims.get(claimId)!;
      if (claim.state !== "failed") throw new Error("automation-claim-not-failed");
      claim.state = "pending";
      claim.run += 1;
      delete claim.error;
      pending.push(claim);
      return claim;
    },
    // Pages as the engine does: newest first by when each claim was made, then by id.
    listAutomationClaims: async ({ automationId, before, limit = 20 }) => {
      const [atMs, id] =
        before === undefined
          ? [Infinity, ""]
          : [Number(before.slice(0, before.indexOf(":"))), before.slice(before.indexOf(":") + 1)];
      const listed = [...claims.values()]
        .filter(
          (claim) =>
            claim.automationId === automationId &&
            (claim.createdAtMs < atMs || (claim.createdAtMs === atMs && claim.claimId < id)),
        )
        .sort(
          (left, right) =>
            right.createdAtMs - left.createdAtMs || (left.claimId < right.claimId ? 1 : -1),
        );
      const last = listed[limit - 1];
      return {
        claims: listed.slice(0, limit),
        next: listed.length > limit && last ? `${last.createdAtMs}:${last.claimId}` : null,
      };
    },
    getAutomationClaim: async (
      input: { claimId: string } | { automationId: string; key: string },
    ) => {
      const claim = [...claims.values()].find((candidate) =>
        "claimId" in input
          ? candidate.claimId === input.claimId
          : candidate.automationId === input.automationId &&
            "key" in candidate.trigger &&
            candidate.trigger.key === input.key,
      );
      return { claim: claim ?? null };
    },
    pruneAutomationHistory: async () => ({ pruned: 0, more: false }),
    readAutomationGroupSkips: async () => ({ aheadAtMs: null, lateAtMs: null }),
    // Each automation's failure most recently settled, as the failure notice shows it.
    listAutomationFailures: async () => {
      const newest = new Map<string, AutomationClaim>();
      for (const claim of claims.values()) {
        const known = newest.get(claim.automationId);
        if (claim.state === "failed" && (!known || claim.updatedAtMs > known.updatedAtMs))
          newest.set(claim.automationId, claim);
      }
      // The engine's count: every failed claim, and every retry of one.
      const generation = (automationId: string) =>
        [...claims.values()]
          .filter((claim) => claim.automationId === automationId)
          .reduce((sum, claim) => sum + claim.run - 1 + (claim.state === "failed" ? 1 : 0), 0);
      return {
        failures: [...newest.values()].map(
          ({ automationId, claimId, attempts, error, updatedAtMs }) => ({
            automationId,
            claimId,
            chainStopped: attempts === 0,
            error: error ?? "",
            updatedAtMs,
            generation: generation(automationId),
          }),
        ),
      };
    },
    // No automation here runs on a schedule.
    claimAutomationSchedule: async () => {
      throw new Error("unused");
    },
    listAutomationScheduleMarks: async () => ({ marks: [] }),
    runAutomationNow: async () => {
      throw new Error("unused");
    },
    // The engine's press rules: a remembered press id answers its claim; the
    // same person's press joins a pending or running claim; anyone else's is busy.
    pressAutomation: async ({ pressId, automationId, recordId, pressedBy, by }) => {
      const summary = (claim: AutomationClaim) => {
        const { fields: _fields, fieldsOmitted: _omitted, ...change } = claim.change;
        return { ...claim, change };
      };
      const remembered = presses.get(pressId);
      if (remembered) return { busy: false, claim: summary(claims.get(remembered)!) };
      const active = [...claims.values()].find(
        (claim) =>
          claim.automationId === automationId &&
          claim.recordId === recordId &&
          claim.change.kind === "button" &&
          (claim.state === "pending" || claim.state === "running"),
      );
      if (active && active.change.onBehalfOf !== pressedBy) return { busy: true, claim: null };
      const claim =
        active ??
        (() => {
          claimCount += 1;
          const created: AutomationClaim = {
            claimId: `atc_claim${claimCount}`,
            automationId,
            trigger: { key: `press:${pressId}` },
            recordId,
            collectionPath: null,
            depth: by.kind === "agent" ? by.depth : 0,
            change: {
              kind: "button",
              authorOriginId: by.kind === "agent" ? by.originId : null,
              actorKind: by.kind,
              onBehalfOf: pressedBy,
              sharedAuthor: null,
              liveCursor: null,
              fields: [],
              fieldsOmitted: 0,
            },
            state: "pending",
            attempts: 0,
            run: 1,
            createdAtMs: Date.UTC(2026, 8, 25, 2, 0),
            updatedAtMs: 0,
          };
          claims.set(created.claimId, created);
          pending.push(created);
          return created;
        })();
      presses.set(pressId, claim.claimId);
      return { busy: false, claim: summary(claim) };
    },
    releaseAutomationClaim: async ({ claimId }) => {
      const claim = claims.get(claimId)!;
      if (claim.state !== "running") throw new Error("Automation claim is not running.");
      claim.state = "pending";
      claim.attempts -= 1;
      pending.push(claim);
      events.push(`released ${claimId}`);
      wake();
      return claim;
    },
  };

  const capture: DesktopRecordEditHost["capture"] = {
    async openRecordSession(path) {
      if (failures.openSession > 0) {
        failures.openSession -= 1;
        throw new Error("The record is open in a live session elsewhere.");
      }
      const record = [...records.values()].find((candidate) => candidate.path === path);
      if (!record) throw new Error(`No record at ${path}.`);
      const session = {
        get initialUpdate() {
          return Y.encodeStateAsUpdate(record.doc);
        },
        async applyDecidedLocalUpdate(
          decide: (doc: Y.Doc) => Uint8Array | null,
          armed?: () => void,
          applyOptions?: {
            idempotencyKey?: string;
            actorOriginId?: string;
            attribution?: ChangeAttributionWire;
          },
        ) {
          const update = decide(record.doc);
          if (update === null) return false;
          session.applyLocalUpdate(update, armed, applyOptions);
          return true;
        },
        applyLocalUpdate(
          update: Uint8Array,
          armed?: () => void,
          applyOptions?: {
            idempotencyKey?: string;
            actorOriginId?: string;
            attribution?: ChangeAttributionWire;
          },
        ) {
          const key = applyOptions?.idempotencyKey;
          const bytes = Buffer.from(update).toString("base64");
          if (key !== undefined && journal.has(key)) {
            // The engine's rule: the same key with other bytes is refused.
            if (journal.get(key) !== bytes)
              throw new DaemonRefusalError(
                { code: "INVALID_PARAMS", message: "idempotency-key-reuse-mismatch", retry: "no" },
                undefined,
              );
            armed?.();
            return;
          }
          if (key !== undefined) journal.set(key, bytes);
          Y.applyUpdate(record.doc, update);
          journaled.push({ path, ...applyOptions });
          armed?.();
        },
        async settleNow() {
          return { materialized: true };
        },
        async close() {},
      };
      return session;
    },
    async writeAuthoredFile(absolutePath, content, _author, writeOptions) {
      const text = typeof content === "string" ? content : Buffer.from(content).toString("utf8");
      if (failures.authoredWrite > 0) {
        failures.authoredWrite -= 1;
        throw new Error("dohc could not write the record file.");
      }
      const path = relative(root, absolutePath).replaceAll("\\", "/");
      await mkdir(dirname(absolutePath), { recursive: true });
      // The engine adopts the file under the id its frontmatter names.
      const id = /id: (rec_[a-z2-7]+)/.exec(text)![1]!;
      await writeFile(absolutePath, text, { flag: writeOptions?.createOnly ? "wx" : "w" });
      records.set(id, {
        id,
        path,
        collection: dirname(path).replaceAll("\\", "/"),
        doc: new Y.Doc(),
      });
      queueMicrotask(() => {
        for (const listener of settleListeners) listener([path]);
      });
      return {
        resolvedAbsolutePath: absolutePath,
        materializeOutcome: "applied",
        objectId: "object",
        momentId: "moment",
        deduped: false,
      };
    },
  };

  let roster: ReachRoster = OWNER;
  let updates = 0;
  // The store main makes, which writes only while the engine's open stands.
  const opened = { workspaceId: "workspace", rootPath: root };
  await localState.open(opened);
  const baseStore = createAutomationRunStore(localAutomationStoreFolder(opened), undefined, {
    listSharedUpdates: true,
  });
  let beforeRecord: (() => void) | null = null;
  const store: AutomationRunStore = {
    ...baseStore,
    appendEffect: async (run, applied) => {
      const hook = beforeRecord;
      beforeRecord = null;
      hook?.();
      await baseStore.appendEffect(run, applied);
    },
  };
  const runsChanged: string[] = [];
  const failureReports: AutomationFailureReport[] = [];
  const switchedOff: AutomationSwitchedOff[] = [];
  const recordWrites: CollectionAutomationsOptions["withRecordWrites"] = async (signal, work) =>
    await work(
      collectionRecordWrites(
        desktopRecordEditContext({
          person: { kind: "human", humanId: "local:test" },
          capture,
          workspaceRoot: root,
          signal,
          withAdapter: async (read) => await read(engine),
          onCaptureSettled: (listener) => {
            settleListeners.add(listener);
            return () => settleListeners.delete(listener);
          },
        }),
      ),
    );
  // A new executor over the same engine, files, and saved runs, as after a restart.
  const makeExecutor = (extra: Partial<CollectionAutomationsOptions> = {}) =>
    new CollectionAutomations({
      withEngine: async (work) => await work(engine),
      withRecordWrites: recordWrites,
      readText: async (path) => {
        try {
          const text = await readFile(join(root, path), "utf8");
          return { text, truncated: false, contentHash: sha256(text) };
        } catch {
          return null;
        }
      },
      writeText: async (path, text, expectedContentHash) => {
        if (sha256(await readFile(join(root, path), "utf8")) !== expectedContentHash)
          return { status: "conflict" };
        await writeFile(join(root, path), text);
        return { status: "written" };
      },
      pathExists: (path) =>
        stat(join(root, path)).then(
          () => true,
          () => false,
        ),
      roster: async () => roster,
      cachedRoster: async () => roster,
      evaluator: options.evaluator ?? evaluator,
      store,
      onRunsChanged: () => {
        runsChanged.push("changed");
        wake();
      },
      reportFailure: async (report) => {
        failureReports.push(report);
        wake();
      },
      withdrawFailure: async () => undefined,
      onSwitchedOff: (switched) => {
        switchedOff.push(switched);
        wake();
      },
      onHoldsChanged: () => undefined,
      onAutomationsChanged: () => {
        automationsChanged += 1;
        wake();
      },
      groupList: async () => [],
      chat: {
        hasMessage: async (id) => messages.some((message) => message.messageId === id),
        directory: async (current) => chatDirectoryOf([], current),
        write: async (_signal, message) => {
          if (!messages.some((written) => written.effectId === message.effectId))
            messages.push(message);
        },
      },
      groupHost: async () => 0,
      groupRelayRecord: async () => ({ generation: 0, handover: null }),
      reachRelayRecord: async () => ({ generation: 0, reach: null, everShared: false }),
      requestHost: async () => undefined,
      groupMessagesSkipped: async () => undefined,
      readMessageBody: async () => null,
      postNotice: async () => undefined,
      personName: (userId) => (userId === "user-ice" ? "Ice" : userId),
      mayRetryPress: options.mayRetryPress ?? (async () => true),
      onPressSettled: (event) => {
        pressEvents.push({ settled: event });
        wake();
      },
      onPressWaiting: (event) => {
        pressEvents.push({ waiting: event });
        wake();
      },
      onError: () => undefined,
      withDatasetHost: async () => null,
      // Undo writes through the same seam as the runs, as it does on a desktop.
      withUndoWrites: recordWrites,
      ...extra,
    });
  const executor = makeExecutor();

  const claim = (automationId: string, record: FakeRecord, change: Partial<RecordChange> = {}) => {
    claimCount += 1;
    const created: AutomationClaim = {
      claimId: `atc_claim${claimCount}`,
      automationId,
      trigger: { historyId: claimCount },
      recordId: record.id,
      collectionPath: record.collection,
      depth: 0,
      change: {
        kind: "changed",
        authorOriginId: null,
        actorKind: "human",
        onBehalfOf: null,
        sharedAuthor: null,
        liveCursor: null,
        fields: [
          {
            field: "Status",
            historyId: claimCount,
            previous: { value: "Doing" },
            next: { value: "Done" },
          },
        ],
        fieldsOmitted: 0,
        ...change,
      },
      state: "pending",
      attempts: 0,
      run: 1,
      createdAtMs: Date.UTC(2026, 8, 25, 1, 30) + claimCount,
      updatedAtMs: 0,
    };
    claims.set(created.claimId, created);
    pending.push(created);
    return created;
  };
  const settledClaim = async (created: AutomationClaim) => {
    await until(() => created.state === "done" || created.state === "failed");
    return created;
  };

  return {
    root,
    executor,
    makeExecutor,
    engine,
    records,
    claims,
    journaled,
    events,
    failures,
    runsChanged,
    failureReports,
    switchedOff,
    pressEvents,
    automationsChanged: () => automationsChanged,
    addRecord,
    claim,
    settledClaim,
    until,
    writeAutomations,
    requeue: (claim: AutomationClaim) => {
      pending.push(claim);
    },
    fieldsOf,
    setRoster: (next: ReachRoster) => {
      roster = next;
    },
    beforeNextRecord: (hook: () => void) => {
      beforeRecord = hook;
    },
    messages,
  };
}

const TASKS = "collection:Tasks#bump";

const BUMP = [
  "  - id: bump",
  "    name: Bump",
  "    when: {field-changed: Status}",
  "    do:",
  "      - set: {Count: '=record.Count + 1'}",
  "      - add-record: {Title: Bumped}",
  "        collection: Log",
].join("\n");

describe("personal automation steps", () => {
  const tasks = `  - id: ask
    name: Ask
    when: {field-changed: Status}
    do:
      - wake-agent: Check
        person: user-owner
      - set: {Note: saved}
`;
  const id = "collection:Tasks#ask";
  const guest = { kind: "named", userId: "guest", grantId: "g", grantGeneration: 1 } as const;

  it("checks member edit access at the source folder of a chain", async () => {
    const w = await world({ collections: ["Tasks", "Source"], automations: { Tasks: tasks } });
    w.setRoster({
      kind: "owner",
      ownerUserId: "user-owner",
      grants: [
        {
          ...editor("guest@example.test", []),
          files: {
            paths: [],
            versionId: null,
            access: "edit",
            memberReach: {
              role: "member",
              level: "view",
              rules: [
                ["Source", "edit"],
                ["Tasks", "view"],
              ],
            },
          },
        },
      ],
    });
    const parent = w.claim(
      "collection:Source#first",
      w.addRecord("Source", "first", { Status: "Done" }),
      { onBehalfOf: "user-owner" },
    );
    const record = w.addRecord("Tasks", "task", { Status: "Done" });
    const claim = w.claim(id, record, {
      actorKind: "automation",
      authorOriginId: parent.automationId,
      onBehalfOf: "user-owner",
    });
    claim.depth = 1;
    claim.parentClaimId = parent.claimId;
    await w.executor.open();
    await w.settledClaim(claim);
    expect(w.fieldsOf(record)).toMatchObject({ Note: "saved" });
    expect(w.messages).toHaveLength(0);
    await w.executor.dispose();
  });

  it("keeps local file edits working without a signed-in account", async () => {
    const w = await world({ automations: { Tasks: tasks.replace("user-owner", "local") } });
    w.setRoster({ kind: "owner", ownerUserId: null, localPersonId: "local", grants: [] });
    const claim = w.claim(id, w.addRecord("Tasks", "task", { Status: "Done" }), {
      actorKind: null,
    });
    await w.executor.open();
    await w.settledClaim(claim);
    expect(w.messages).toHaveLength(1);
    await w.executor.dispose();
  });

  it("follows a record write to its original claim", async () => {
    const w = await world({ automations: { Tasks: tasks } });
    const record = w.addRecord("Tasks", "task", { Status: "Done" });
    const parent = w.claim("collection:Tasks#first", record, {
      sharedAuthor: guest,
      onBehalfOf: guest.userId,
    });
    const claim = w.claim(id, record, {
      actorKind: "automation",
      authorOriginId: parent.automationId,
      onBehalfOf: "user-owner",
    });
    claim.depth = 1;
    claim.parentClaimId = parent.claimId;
    await w.executor.open();
    await w.settledClaim(claim);
    expect(w.messages).toHaveLength(0);
    expect(w.fieldsOf(record)).toMatchObject({ Note: "saved" });
    await w.executor.dispose();
  });
  it.each([
    ["a named grant", { sharedAuthor: guest, onBehalfOf: "guest" }, false],
    [
      "the owner's live edit",
      { actorKind: null, liveCursor: 10, authorOriginId: "user-owner" },
      true,
    ],
    ["an unverified author", { actorKind: null, authorOriginId: "user-owner" }, false],
    [
      "an incoming webhook",
      { actorKind: "automation", authorOriginId: "webhook:orders", onBehalfOf: "user-owner" },
      false,
    ],
    ["the owner", { onBehalfOf: "user-owner" }, true],
  ] as const)("checks %s without losing the next step", async (_, change, allowed) => {
    const w = await world({ automations: { Tasks: tasks } });
    const record = w.addRecord("Tasks", "task", { Status: "Done" });
    const claim = w.claim(id, record, change);
    await w.executor.open();
    await w.settledClaim(claim);
    expect(claim).toMatchObject({ state: "done" });
    expect(w.fieldsOf(record)).toMatchObject({ Note: "saved" });
    expect(w.messages).toHaveLength(allowed ? 1 : 0);
    if (!allowed)
      expect((await w.executor.runs(id)).runs[0]?.writes).toContainEqual({ kind: "wake-skipped" });
    await w.executor.dispose();
  });
});

describe("Collection automations", () => {
  it("refuses to apply a saved change, with the reason, once the person can no longer edit the shared file", async () => {
    const w = await world({
      automations: {
        Tasks:
          "  - id: finish\n    name: Finish\n    when: {field-changed: Status, to: Done}\n    do: [{set: {Note: saved}}]\n",
      },
    });
    const record = w.addRecord("Tasks", "one", { Status: "Done", Note: "draft" });
    const claim = w.claim("collection:Tasks#finish", record);
    // The shared host did not accept the run's write to the shared file.
    w.engine.sharedFileUpdateStates = async (writes) => writes.map(() => "not-accepted");
    const executor = w.makeExecutor({
      withRecordWrites: async (_signal, work) =>
        work({
          setFields: async () => ({
            replaced: { Note: "draft" },
            kept: {},
            sharedFileUpdates: {
              Note: {
                outboxId: "outbox-one",
                appendKey: "write/Note",
                nativeHeadSequence: 2,
                binding: {
                  workspaceId: "workspace",
                  mainVersionId: "main",
                  objectId: record.id,
                  lineageClaimId: "a".repeat(64),
                  currentPath: record.path,
                  selectorPaths: ["Tasks"],
                  restoreFenceGeneration: 0,
                },
              },
            },
          }),
          create: async () => {
            throw new Error("No added record");
          },
        }),
      withUndoWrites: async () => {
        throw new Error("The shared file is unavailable. Restore access, then try again.");
      },
    });
    onTestFinished(() => executor.dispose());
    await executor.open();
    await w.settledClaim(claim);

    expect(
      await executor.applySharedChange({
        automationId: claim.automationId,
        claimId: claim.claimId,
        recordId: record.id,
        field: "Note",
      }),
    ).toEqual({
      status: "refused",
      reason: "The shared file is unavailable. Restore access, then try again.",
    });
    expect(w.fieldsOf(record)).toMatchObject({ Note: "draft" });
    expect(await executor.listedRun(claim.automationId, claim.claimId)).toMatchObject({
      sharedSettlementNotAccepted: true,
    });
  });

  it("switches off an automation after three runs in a row time out, and says so in the failure", async () => {
    const timingOut: Parameters<typeof createAutomationFormulaEvaluator>[0] = () => ({
      evaluate: async (_scope, formulas) =>
        formulas.map(() => ({
          ok: false as const,
          error: { code: "timeout" as const, message: "The formula ran longer than 100 ms." },
        })),
      runCode: async () => {
        throw new Error("unused");
      },
      close: async () => undefined,
    });
    const w = await world({
      automations: {
        Tasks:
          "  - id: slow\n    name: Slow\n    when: {field-changed: Status}\n    do: [{set: {Note: '=spin()'}}]\n",
      },
      evaluator: createAutomationFormulaEvaluator(timingOut).forWorkspace("workspace"),
    });
    const task = w.addRecord("Tasks", "one", { Status: "Done" });
    const claims = Array.from({ length: TIMEOUTS_BEFORE_SWITCH_OFF }, () =>
      w.claim("collection:Tasks#slow", task),
    );
    await w.executor.open();
    for (const claim of claims) await w.settledClaim(claim);

    expect(TIMEOUTS_BEFORE_SWITCH_OFF).toBe(3);
    expect(claims.map((claim) => claim.state)).toEqual(["failed", "failed", "failed"]);
    expect(claims[1]!.error).not.toContain(AUTOMATION_SWITCHED_OFF_BODY);
    expect(claims[2]!.error).toContain(AUTOMATION_SWITCHED_OFF_BODY);
    const reported = (claimId: string) =>
      w.failureReports.find((report) => report.failure.claimId === claimId);
    await w.until(() => reported(claims[2]!.claimId) !== undefined);
    expect(reported(claims[1]!.claimId)?.failure.switchedOff).toBeUndefined();
    expect(reported(claims[2]!.claimId)?.failure.switchedOff).toEqual({
      reason: "consecutive-timeouts",
      collectionPath: "Tasks",
    });
    expect(await readFile(join(w.root, "Tasks", "automations.yaml"), "utf8")).toContain(
      "enabled: false",
    );
    // Its own switch off is no person's, so nobody hears who did it.
    const reads = w.automationsChanged();
    w.executor.handleWatcherEvents([{ operation: "update", path: "Tasks/automations.yaml" }]);
    await w.until(() => w.automationsChanged() > reads);
    expect(w.switchedOff).toEqual([]);
  });

  it("runs a failed press again only for the person who pressed it or the owner", async () => {
    const w = await world({
      automations: {
        Tasks:
          "  - id: paid\n    name: Paid\n    when: {button: Mark paid}\n    do: [{set: {Total: '=record.Missing.length'}}]\n",
      },
      mayRetryPress: async (pressedBy) => pressedBy === "user-ice",
    });
    const invoice = w.addRecord("Tasks", "invoice", {});
    await w.executor.open();
    const pressed = await w.executor.press(
      {
        collectionPath: "Tasks",
        field: "Mark paid",
        recordId: invoice.id,
        pressId: "press-1",
        pressedBy: "user-ana",
        confirmed: [],
        by: { kind: "human" },
      },
      () => undefined,
    );
    if (pressed.busy) throw new Error("Expected a claim");
    const claim = await w.settledClaim(w.claims.get(pressed.claimId)!);
    expect(claim.state).toBe("failed");
    await w.until(() => w.pressEvents.length > 0);
    expect(w.pressEvents).toEqual([
      { settled: { claimId: claim.claimId, outcome: "failed", error: claim.error } },
    ]);
    await expect(
      w.executor.retry({
        automationId: "collection:Tasks#paid",
        claimId: claim.claimId,
        startOver: false,
      }),
    ).resolves.toEqual({
      status: "refused",
      reason:
        "Only the person who pressed this button, or the workspace's owner, can run it again.",
    });
    expect(claim.state).toBe("failed");
  });

  it("fails a run whose step reaches past what every editor can reach, before anything is written", async () => {
    const w = await world({
      collections: ["Tasks", "Budget"],
      automations: {
        Tasks: [
          "  - id: spend",
          "    name: Spend",
          "    when: {field-changed: Status}",
          "    do: [{set: {Seen: true}}, {add-record: {Amount: 5}, collection: Budget}]",
        ].join("\n"),
      },
    });
    w.setRoster({
      kind: "owner",
      ownerUserId: "user-owner",
      grants: [editor("ana@dohc.test", ["Tasks"])],
    });
    const task = w.addRecord("Tasks", "one", { Status: "Done" });
    const claim = w.claim("collection:Tasks#spend", task);
    await w.executor.open();
    await w.settledClaim(claim);

    expect(claim).toMatchObject({ state: "failed", error: "ana@dohc.test cannot edit Budget." });
    expect(w.fieldsOf(task)).toEqual({ Status: "Done" });
    expect(w.journaled).toEqual([]);
    // The failure notices re-read once the claim settles.
    await w.until(() => w.runsChanged.length === 1);
  });

  it("fails closed when a run's saved progress cannot be read, instead of starting over", async () => {
    const w = await world({ collections: ["Tasks", "Log"], automations: { Tasks: BUMP } });
    const task = w.addRecord("Tasks", "one", { Status: "Done", Count: 2 });
    w.failures.authoredWrite = 1;
    const claim = w.claim(TASKS, task);
    await w.executor.open();
    await w.settledClaim(claim);
    const folder = join(w.root, ".dohc", "local", "automations", "runs");
    for (const automation of await readdir(folder)) {
      for (const file of await readdir(join(folder, automation)))
        await writeFile(join(folder, automation, file), "{ torn");
    }
    await expect(
      w.executor.retry({ automationId: TASKS, claimId: claim.claimId, startOver: false }),
    ).resolves.toEqual({ status: "refused", reason: UNREADABLE_RUN_ERROR });
    // A crash requeue does not start it over either.
    claim.state = "pending";
    w.requeue(claim);
    w.executor.notifyClaimed();
    await w.until(() => claim.state === "failed" && claim.error === UNREADABLE_RUN_ERROR);
    expect(w.fieldsOf(task).Count).toBe(3);
  });

  const STAMP = [
    "  - id: stamp",
    "    name: Stamp",
    "    when: {field-changed: Status}",
    "    do:",
    "      - set: {Count: '=record.Count + 1', Note: done}",
    "      - add-record: {Title: Stamped}",
    "        collection: Log",
  ].join("\n");

  it("undoes a run as the person, keeps what someone changed since, and moves the records it added to the trash", async () => {
    const w = await world({ collections: ["Tasks", "Log"], automations: { Tasks: STAMP } });
    const task = w.addRecord("Tasks", "one", { Status: "Done", Count: 2, Note: "old" });
    const claim = w.claim("collection:Tasks#stamp", task);
    await w.executor.open();
    await w.settledClaim(claim);
    expect(w.fieldsOf(task)).toMatchObject({ Count: 3, Note: "done" });
    const [added] = [...w.records.values()].filter((record) => record.collection === "Log");
    task.doc.getMap("frontmatter").set("Note", "theirs");

    const trashed: string[] = [];
    const trash = async (path: string) => {
      trashed.push(path);
      for (const [id, record] of w.records) if (record.path === path) w.records.delete(id);
    };
    w.setRoster({ kind: "unknown", problem: { kind: "unchecked", next: "Try again later." } });
    await w.executor.idle();
    const pokes = w.runsChanged.length;
    await expect(
      w.executor.undo(
        { automationId: "collection:Tasks#stamp", claimId: claim.claimId, deletes: null },
        trash,
      ),
    ).resolves.toEqual({
      status: "undone",
      reverted: 1,
      removed: 1,
      changedSince: 1,
      missing: 0,
      kept: 0,
      irreversible: 0,
      actions: 0,
      deleted: 0,
      keptChanged: 0,
      gone: 0,
      actionsReversed: 0,
    });
    // Every window reads again, not only the pane that asked for the Undo.
    expect(w.runsChanged).toHaveLength(pokes + 1);
    expect(w.fieldsOf(task)).toMatchObject({ Count: 2, Note: "theirs" });
    expect(trashed).toEqual([added!.path]);
    expect(w.journaled.at(-1)).toMatchObject({
      path: task.path,
      actorOriginId: "local:test",
      attribution: { actorKind: "human", onBehalfOf: "local:test", depth: 0 },
    });

    // Note kept a later value, so Undo can try it again, and keeps it again.
    const [run] = (await w.executor.runs("collection:Tasks#stamp")).runs;
    expect(run).toMatchObject({ state: "done", undone: false, chainStopped: false });
    await expect(
      w.executor.undo(
        { automationId: "collection:Tasks#stamp", claimId: claim.claimId, deletes: null },
        trash,
      ),
    ).resolves.toEqual({
      status: "undone",
      reverted: 0,
      removed: 0,
      deleted: 0,
      keptChanged: 0,
      gone: 0,
      changedSince: 1,
      missing: 0,
      kept: 0,
      irreversible: 0,
      actions: 0,
      actionsReversed: 0,
    });
    expect(trashed).toEqual([added!.path]);
    task.doc.getMap("frontmatter").set("Note", "done");
    await expect(
      w.executor.undo(
        { automationId: "collection:Tasks#stamp", claimId: claim.claimId, deletes: null },
        trash,
      ),
    ).resolves.toMatchObject({ status: "undone", reverted: 1, changedSince: 0 });
    expect(w.fieldsOf(task).Note).toBe("old");
    expect((await w.executor.runs("collection:Tasks#stamp")).runs[0]).toMatchObject({
      undone: true,
    });
    await expect(
      w.executor.undo(
        { automationId: "collection:Tasks#stamp", claimId: claim.claimId, deletes: null },
        trash,
      ),
    ).resolves.toEqual({ status: "refused", reason: "You already undid this run." });
  });

  it("marks an Undo started before it reverses anything, so nothing resumes over it, and resumes it next time", async () => {
    const w = await world({ collections: ["Tasks", "Log"], automations: { Tasks: STAMP } });
    const task = w.addRecord("Tasks", "one", { Status: "Done", Count: 2, Note: "old" });
    // The run sets its fields, then cannot add its record, so its plan could resume.
    w.failures.authoredWrite = 1;
    const claim = w.claim("collection:Tasks#stamp", task);
    await w.executor.open();
    await w.settledClaim(claim);
    expect(claim.state).toBe("failed");

    // Undo stops before it puts anything back: the record cannot be opened.
    w.failures.openSession = 1;
    await expect(
      w.executor.undo(
        { automationId: "collection:Tasks#stamp", claimId: claim.claimId, deletes: null },
        async () => undefined,
      ),
    ).rejects.toThrow("The record is open in a live session elsewhere.");
    expect(w.fieldsOf(task)).toMatchObject({ Count: 3, Note: "done" });
    const [stopped] = (await w.executor.runs("collection:Tasks#stamp")).runs;
    expect(stopped).toMatchObject({ undone: false });
    await expect(
      w.executor.retry({
        automationId: "collection:Tasks#stamp",
        claimId: claim.claimId,
        startOver: false,
      }),
    ).resolves.toEqual({ status: "refused", reason: UNFINISHED_UNDO_ERROR });
    // Even once the automation changes, reading the run does not offer to start over: Try again refuses.
    await w.writeAutomations("Tasks", STAMP.replace("Title: Stamped", "Title: Stamped again"));
    // The executor reads the file again before it answers.
    w.executor.handleWatcherEvents([{ operation: "update", path: "Tasks/automations.yaml" }]);
    expect(await w.executor.run("collection:Tasks#stamp", claim.claimId)).toMatchObject({
      definitionChanged: true,
      startsOver: false,
    });
    await expect(
      w.executor.retry({
        automationId: "collection:Tasks#stamp",
        claimId: claim.claimId,
        startOver: true,
      }),
    ).resolves.toEqual({ status: "refused", reason: UNFINISHED_UNDO_ERROR });
    await w.writeAutomations("Tasks", STAMP);
    w.executor.handleWatcherEvents([{ operation: "update", path: "Tasks/automations.yaml" }]);
    expect(await w.executor.run("collection:Tasks#stamp", claim.claimId)).toMatchObject({
      definitionChanged: false,
    });
    // A requeue from the engine's recovery does not resume the plan either.
    claim.state = "pending";
    w.requeue(claim);
    w.executor.notifyClaimed();
    await w.until(() => claim.state === "failed" && claim.error === UNFINISHED_UNDO_ERROR);
    expect([...w.records.values()].filter((record) => record.collection === "Log")).toEqual([]);

    await expect(
      w.executor.undo(
        { automationId: "collection:Tasks#stamp", claimId: claim.claimId, deletes: null },
        async () => undefined,
      ),
    ).resolves.toEqual({
      status: "undone",
      reverted: 2,
      removed: 0,
      changedSince: 0,
      missing: 0,
      kept: 0,
      irreversible: 0,
      actions: 0,
      deleted: 0,
      keptChanged: 0,
      gone: 0,
      actionsReversed: 0,
    });
    expect(w.fieldsOf(task)).toMatchObject({ Count: 2, Note: "old" });
    const [finished] = (await w.executor.runs("collection:Tasks#stamp")).runs;
    expect(finished).toMatchObject({ undone: true });
  });

  it("keeps every automation waiting when the saved verdicts cannot be read, until the holds are reset and allowed", async () => {
    const w = await world({
      automations: {
        Tasks:
          "  - id: seen\n    name: Seen\n    when: {field-changed: Status}\n    do: [{set: {Seen: true}}]\n",
      },
    });
    await mkdir(join(w.root, ".dohc", "local", "automations"), { recursive: true });
    await writeFile(join(w.root, ".dohc", "local", "automations", "reach.json"), "{ torn");
    const task = w.addRecord("Tasks", "one", { Status: "Done" });
    const claim = w.claim("collection:Tasks#seen", task);
    await w.executor.open();
    await w.until(() => w.events.includes(`released ${claim.claimId}`));
    expect(w.executor.holdState()).toEqual({
      holds: [],
      stops: [],
      unreadable: true,
      unprovenPaths: [],
    });
    expect(await w.executor.automationsIn("Tasks")).toMatchObject({
      automations: [{ reach: { kind: "waiting", reason: UNREADABLE_REACH } }],
    });
    // Nothing overwrote the file dohc could not read.
    expect(
      await readFile(join(w.root, ".dohc", "local", "automations", "reach.json"), "utf8"),
    ).toBe("{ torn");

    // Every run waits, so no field is marked.
    await expect(w.executor.fieldMarks("Tasks")).resolves.toEqual([]);

    await expect(w.executor.resetHolds()).resolves.toBe("reset");
    const { holds, unreadable } = w.executor.holdState();
    expect(unreadable).toBe(false);
    expect(holds).toMatchObject([
      { automationId: "collection:Tasks#seen", step: "0", stoppedFor: null },
    ]);
    await w.executor.confirmReach({
      automationId: holds[0]!.automationId,
      definitionHash: holds[0]!.definitionHash,
      step: "0",
      seq: holds[0]!.seq,
    });
    await w.settledClaim(claim);
    expect(w.fieldsOf(task).Seen).toBe(true);
  });
});

describe("code steps", () => {
  // One automation whose only step runs `code`, then the steps after it.
  const coded = (code: string, ...after: string[]) =>
    [
      "  - id: code",
      "    name: Code",
      "    when: {field-changed: Status}",
      "    do:",
      "      - run: |",
      ...code.split("\n").map((line) => `          ${line}`),
      ...after,
    ].join("\n");
  const CODE = "collection:Tasks#code";

  it("resumes after a crash with the changes its code returned, without running the code again", async () => {
    let runs = 0;
    const counting: AutomationFormulaEvaluator = {
      evaluate: evaluator.evaluate,
      runCode: async (...args) => {
        runs += 1;
        return await evaluator.runCode(...args);
      },
    };
    const w = await world({
      collections: ["Tasks", "Log"],
      evaluator: counting,
      automations: {
        Tasks: coded(
          "return { set: { Count: ctx.record.Count + 1 }, records: [{ action: 'add', collection: 'Log', fields: { Title: 'Bumped' } }] };",
        ),
      },
    });
    const task = w.addRecord("Tasks", "one", { Status: "Done", Count: 2 });
    const paused = Promise.withResolvers<void>();
    // The engine restarts once the first change lands.
    w.beforeNextRecord(() => {
      w.executor.pauseForEngineRestart();
      paused.resolve();
    });
    const claim = w.claim(CODE, task);
    await w.executor.open();
    await paused.promise;
    await w.executor.dispose();
    expect(w.fieldsOf(task).Count).toBe(3);
    expect([...w.records.values()].filter((record) => record.collection === "Log")).toEqual([]);

    await w.makeExecutor().open();
    await w.settledClaim(claim);
    expect(claim.state).toBe("done");
    expect(runs).toBe(1);
    expect(w.fieldsOf(task).Count).toBe(3);
    expect(
      [...w.records.values()]
        .filter((record) => record.collection === "Log")
        .map((record) => w.fieldsOf(record).Title),
    ).toEqual(["Bumped"]);
  });

  it("does not run code that someone who cannot view its Collection can change", async () => {
    const w = await world({
      collections: ["Tasks", "Log"],
      automations: {
        Tasks: [
          "  - id: code",
          "    name: Code",
          "    when: {field-changed: Status}",
          "    do:",
          "      - run-file: scripts/copy.js",
        ].join("\n"),
      },
    });
    await mkdir(join(w.root, "Tasks", "scripts"), { recursive: true });
    await writeFile(
      join(w.root, "Tasks", "scripts", "copy.js"),
      "return { records: [{ action: 'add', collection: 'Log', fields: { Note: ctx.record.Note } }] };\n",
    );
    // Ana can change the code and Log, but she cannot view Tasks.
    w.setRoster({
      kind: "owner",
      ownerUserId: "user-owner",
      grants: [editor("ana@dohc.test", ["Tasks/scripts/copy.js", "Log"])],
    });
    const claim = w.claim(CODE, w.addRecord("Tasks", "one", { Status: "Done", Note: "private" }));
    await w.executor.open();
    await w.settledClaim(claim);
    expect(claim).toMatchObject({ state: "failed", error: "ana@dohc.test cannot view Tasks." });
    expect([...w.records.values()].filter((record) => record.collection === "Log")).toEqual([]);
  });

  it("refuses a change the code names outside what every editor can reach, before anything is written", async () => {
    const w = await world({
      collections: ["Tasks", "Budget"],
      automations: {
        Tasks: coded(
          "return { set: { Seen: true }, records: [{ action: 'add', collection: 'Budget', fields: { Amount: 5 } }] };",
        ),
      },
    });
    w.setRoster({
      kind: "owner",
      ownerUserId: "user-owner",
      grants: [editor("ana@dohc.test", ["Tasks"])],
    });
    const task = w.addRecord("Tasks", "one", { Status: "Done" });
    const claim = w.claim(CODE, task);
    await w.executor.open();
    await w.settledClaim(claim);
    expect(claim).toMatchObject({
      state: "failed",
      error:
        "The code in step 1 changes records. This automation cannot use the requested Collection or fields.",
    });
    expect(w.fieldsOf(task)).toEqual({ Status: "Done" });
    expect(w.journaled).toEqual([]);

    // Ana leaves. The change her reach stopped now waits for a current editor.
    w.setRoster(OWNER);
    const second = w.claim(CODE, task);
    w.executor.notifyClaimed();
    await w.until(() => w.events.includes(`released ${second.claimId}`));
    expect(w.journaled).toEqual([]);
    const [hold] = w.executor.holds();
    expect(hold).toMatchObject({
      step: "0",
      action: "change",
      target: "Budget",
      recipient: "Budget",
      stoppedFor: "ana@dohc.test",
    });

    await expect(w.executor.confirmReach({ ...hold!, recipient: hold!.recipient! })).resolves.toBe(
      "confirmed",
    );
    await w.settledClaim(second);
    expect(second.state).toBe("done");
    expect(
      [...w.records.values()]
        .filter((record) => record.collection === "Budget")
        .map((record) => w.fieldsOf(record)),
    ).toEqual([{ Amount: 5 }]);
  });
});
