import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import * as Y from "yjs";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import type { CollectionQueryFilter, CollectionRecord } from "@dohc/workspace-contracts/collection";
import type {
  AutomationClaim,
  AutomationClaimMessage,
  AutomationGroupRelayRecord,
  ChangeAttributionWire,
} from "@dohc/workspace-engine-client";
import type { RelayButtonAuthority } from "@dohc/workspace-contracts/relay";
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
  type ReportedFailure,
  type StoredRun,
  type StoredSubscription,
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
  GROUP_CHANGED_ERROR,
  UNFINISHED_UNDO_ERROR,
  UNREADABLE_RUN_ERROR,
} from "@dohc/automation-executor/collection-automation-run";
import {
  AutomationChatSessionWait,
  chatDirectoryOf,
  type AutomationChatMessage,
  type AutomationNotice,
  type ChatDirectoryChannel,
  type ChatNeeds,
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
const FIELDS = [
  "Status",
  "Count",
  "Note",
  "Title",
  "Mark",
  "X",
  "Seen",
  "Amount",
  "Points",
  "Swept",
  "Checked",
  "Project",
  "Finished on",
  "Archived on",
  "Paid",
  "Paid by",
  "Pressed",
  "Button",
  "Total",
  "A",
  "B",
  "C",
  "D",
  "E",
  "Details",
  "Stamped",
  "Asked by",
];
const SCHEMA = `fields:\n${FIELDS.map((field) => `  ${field}:\n    type: text\n`).join("")}`;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function world(options: {
  collections?: string[];
  automations: Record<string, string>;
  evaluator?: AutomationFormulaEvaluator;
  deadline?: (abort: () => void) => () => void;
  withRecordWrites?: (signal: AbortSignal, events: string[]) => Promise<void>;
  /** A controlled wake when testing a released claim. The engine RPC itself emits none. */
  onClaimReleased?: (claim: AutomationClaim) => void;
  /** The engine gives no answer to settles until this is set false. */
  unanswered?: { settle: boolean };
  /** The engine refuses the next settle this many times: its recovery took the claim back. */
  refused?: { settle: number; stillRunning?: boolean };
  /** The workspace's chats, for automations that post. */
  channels?: ChatDirectoryChannel[];
  /** Whether this computer is the automation host; true unless a test says otherwise. */
  runsGroupTriggers?: boolean;
  /** Whole message bodies by id, for claims that carried them truncated. */
  messageBodies?: Record<string, string>;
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
  const authored: Array<{ path: string; author: unknown }> = [];
  const claims = new Map<string, AutomationClaim>();
  const pending: AutomationClaim[] = [];
  const presses = new Map<string, string>();
  const pressEvents: unknown[] = [];
  const subscriptions = new Map<string, StoredSubscription>();
  // The host generation the engine last watched Group subscriptions at, and
  // the relay record each new generation read.
  let groupGeneration = 0;
  const relayRecords: AutomationGroupRelayRecord[] = [];
  const groupSkips: { aheadAtMs: number | null; lateAtMs: number | null } = {
    aheadAtMs: null,
    lateAtMs: null,
  };
  // Each Group message skip the owner was told about.
  const skipNotices: Array<{ reason: string; atMs: number }> = [];
  const frozenGroups = new Map<string, StoredSubscription>();
  const marks = new Map<
    string,
    Awaited<ReturnType<CollectionAutomationEngine["listAutomationScheduleMarks"]>>["marks"][number]
  >();
  const settleListeners = new Set<(paths: readonly string[] | null) => void>();
  const waiters = new Set<() => void>();
  const events: string[] = [];
  // Messages the automations wrote, once per effect as the engine keeps them.
  const messages: AutomationChatMessage[] = [];
  let chatWrites = 0;
  let beforeChatWrite: ((message: AutomationChatMessage) => Promise<void>) | null = null;
  // What each directory read was asked for.
  const directoryNeeds: ChatNeeds[] = [];
  // The run signal each notice was sent under.
  const noticeSignals: AbortSignal[] = [];
  // Notices the automations sent, once per id as the outbox keeps them.
  const notices: AutomationNotice[] = [];
  let beforeNotice: ((notice: AutomationNotice) => Promise<void>) | null = null;
  let idleDrains = 0;
  // Each count fails that many of the next calls.
  const failures = { authoredWrite: 0, openSession: 0, capture: 0 };
  // Fails the one record session opened this many calls from now.
  let opens = 0;
  let failOpenAt: number | null = null;
  let holdsChanged = 0;
  let automationsChanged = 0;
  let hostRequests = 0;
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
    subscribeAutomation: async (input) => {
      subscriptions.set(input.automationId, input);
      wake();
      return { subscribed: true };
    },
    unsubscribeAutomation: async ({ automationId }) => {
      subscriptions.delete(automationId);
      wake();
      return { unsubscribed: true };
    },
    // The engine's Group rules: a release freezes them all and answers the
    // handover, the same when repeated; a watch at a host generation it has
    // not watched at asks for the relay's record first, then sets the whole
    // set.
    releaseAutomationGroups: async () => {
      for (const subscription of [...subscriptions.values()]) {
        if (!("groupId" in subscription)) continue;
        subscriptions.delete(subscription.automationId);
        frozenGroups.set(subscription.automationId, subscription);
      }
      wake();
      return {
        watchedGeneration: groupGeneration,
        handover: {
          floorMs: 0,
          automations: [...frozenGroups.keys()].map((automationId) => ({
            automationId,
            sinceMs: 0,
            decided: [{ messageId: "m-decided", createdAtMs: 1 }],
          })),
        },
      };
    },
    watchAutomationGroups: async ({ generation, subscriptions: watching, relay }) => {
      if (generation !== groupGeneration && relay === undefined) return { needsHandover: true };
      if (generation !== groupGeneration) {
        groupGeneration = generation;
        if (relay !== undefined) relayRecords.push(relay);
      }
      for (const [automationId, subscription] of [...subscriptions]) {
        if ("groupId" in subscription) subscriptions.delete(automationId);
      }
      frozenGroups.clear();
      for (const { automationId, groupId, startsWith } of watching) {
        subscriptions.set(
          automationId,
          startsWith === undefined
            ? { automationId, groupId }
            : { automationId, groupId, startsWith },
        );
      }
      wake();
      return { needsHandover: false };
    },
    claimNextAutomation: async () => {
      // As the engine does, it serves only a claim still pending, never one inserted failed.
      while (pending[0] !== undefined && pending[0].state !== "pending") pending.shift();
      const claim = pending.shift() ?? null;
      if (claim) {
        claim.state = "running";
        claim.attempts += 1;
      } else {
        idleDrains += 1;
        wake();
      }
      return claim ? structuredClone(claim) : null;
    },
    settleAutomationClaim: async ({ claimId, state, error }) => {
      // The desktop's own words when the engine is down, which read like a refusal and are not one.
      if (options.unanswered?.settle) throw new Error("The workspace engine is not running.");
      if (options.refused && options.refused.settle > 0) {
        options.refused.settle -= 1;
        const claim = claims.get(claimId)!;
        if (!options.refused.stillRunning) {
          claim.state = "pending";
          pending.push(claim);
        }
        throw Object.assign(new Error("invalid-input"), {
          wireError: { code: "INVALID_PARAMS", message: "invalid-input" },
        });
      }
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
    pruneAutomationHistory: async ({ keep }) => {
      historyPrunes.push(keep);
      wake();
      return { pruned: 0, more: false };
    },
    // When Group messages last started nothing here, as the engine records it.
    readAutomationGroupSkips: async () => ({ ...groupSkips }),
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
    // The engine's rules: a new or changed schedule only sets its mark, and
    // each due time claims once.
    claimAutomationSchedule: async ({ automationId, scheduleHash, run, throughMs }) => {
      const mark = marks.get(automationId);
      const inserted: AutomationClaim[] = [];
      if (mark?.scheduleHash === scheduleHash) {
        for (const due of run) {
          if (
            [...claims.values()].some(
              (known) =>
                known.automationId === automationId &&
                "key" in known.trigger &&
                known.trigger.key === `schedule:${due}`,
            )
          )
            continue;
          claimCount += 1;
          const created: AutomationClaim = {
            claimId: `atc_claim${claimCount}`,
            automationId,
            trigger: { key: `schedule:${due}` },
            recordId: null,
            collectionPath: null,
            depth: 0,
            change: {
              kind: "schedule",
              authorOriginId: null,
              actorKind: null,
              onBehalfOf: null,
              sharedAuthor: null,
              liveCursor: null,
              fields: [],
              fieldsOmitted: 0,
            },
            state: "pending",
            attempts: 0,
            run: 1,
            createdAtMs: due + 1_000,
            updatedAtMs: 0,
          };
          claims.set(created.claimId, created);
          pending.push(created);
          inserted.push(created);
        }
      }
      const next = { automationId, scheduleHash, throughMs };
      marks.set(automationId, next);
      return { claims: inserted, mark: next };
    },
    listAutomationScheduleMarks: async () => ({ marks: [...marks.values()] }),
    runAutomationNow: async ({ automationId, noticeId }) => {
      const key = `run-now:${noticeId}`;
      const known = [...claims.values()].find(
        (claim) =>
          claim.automationId === automationId &&
          "key" in claim.trigger &&
          claim.trigger.key === key,
      );
      if (known) return { claim: known };
      claimCount += 1;
      const created: AutomationClaim = {
        claimId: `atc_claim${claimCount}`,
        automationId,
        trigger: { key },
        recordId: null,
        collectionPath: null,
        depth: 0,
        change: {
          kind: "schedule",
          authorOriginId: null,
          actorKind: null,
          onBehalfOf: null,
          sharedAuthor: null,
          liveCursor: null,
          fields: [],
          fieldsOmitted: 0,
        },
        state: "pending",
        attempts: 0,
        run: 1,
        createdAtMs: Date.UTC(2026, 8, 25, 12),
        updatedAtMs: 0,
      };
      claims.set(created.claimId, created);
      pending.push(created);
      return { claim: created };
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
      if (rosterAfterPress !== null) {
        roster = rosterAfterPress;
        rosterAfterPress = null;
      }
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
      options.onClaimReleased?.(claim);
      return claim;
    },
  };

  const capture: DesktopRecordEditHost["capture"] = {
    async openRecordSession(path) {
      opens += 1;
      if (failures.openSession > 0 || opens === failOpenAt) {
        failures.openSession = Math.max(0, failures.openSession - 1);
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
    async writeAuthoredFile(absolutePath, content, author, writeOptions) {
      const text = typeof content === "string" ? content : Buffer.from(content).toString("utf8");
      if (failures.authoredWrite > 0) {
        failures.authoredWrite -= 1;
        throw new Error("dohc could not write the record file.");
      }
      const path = relative(root, absolutePath).replaceAll("\\", "/");
      authored.push({ path, author });
      await mkdir(dirname(absolutePath), { recursive: true });
      const requested = /id: (rec_[a-z2-7]+)/.exec(text)![1]!;
      // The engine adopts the file under the id its frontmatter names, or a
      // new one it writes into the file when that id is taken.
      const id = occupied.has(requested) ? `rec_${"reminted".padEnd(26, "a")}` : requested;
      await writeFile(absolutePath, text.replace(requested, id), {
        flag: writeOptions?.createOnly ? "wx" : "w",
      });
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
  let beforeRoster: (() => Promise<void>) | null = null;
  let rosterCalls = 0;
  let beforeRead: (() => void) | null = null;
  // Each pass over the saved runs that reached their end.
  let expiries = 0;
  // Each claim's run as the executor last saved it.
  const lastSaved = new Map<string, StoredRun>();
  // The claims each run history prune kept.
  const historyPrunes: string[][] = [];
  let updates = 0;
  // The store main makes, which writes only while the engine's open stands.
  const opened = { workspaceId: "workspace", rootPath: root };
  await localState.open(opened);
  const baseStore = createAutomationRunStore(localAutomationStoreFolder(opened), undefined, {
    listSharedUpdates: true,
  });
  let failRecordAt: number | null = null;
  let beforeRecord: (() => void) | null = null;
  // Ids the engine treats as taken, so it adopts a file carrying one under a new id.
  const occupied = new Set<string>();
  let saves = 0;
  let records_ = 0;
  // The failures this computer last saved as sent.
  let reportedFailures: ReportedFailure[] = [];
  // Each file the executor wrote, and the automation it wrote as.
  const writtenAs: Array<{ path: string; automationId: string }> = [];
  // How many times the executor has read each file.
  const fileReads = new Map<string, number>();
  // The switched-on automations this computer last saved, per Collection.
  let enabledSaved: ReadonlyMap<string, readonly string[]> = new Map();
  const store: AutomationRunStore = {
    ...baseStore,
    saveEnabledAutomations: async (enabled) => {
      await baseStore.saveEnabledAutomations(enabled);
      enabledSaved = new Map(enabled);
      wake();
    },
    saveReportedFailures: async (failures) => {
      await baseStore.saveReportedFailures(failures);
      reportedFailures = [...failures];
      wake();
    },
    expire: async (before, keeps, from) => {
      const next = await baseStore.expire(before, keeps, from);
      if (next === null) {
        expiries += 1;
        wake();
      }
      return next;
    },
    save: async (run) => {
      saves += 1;
      await baseStore.save(run);
      lastSaved.set(run.claimId, run);
      wake();
    },
    updateState: async (run, state) => {
      await baseStore.updateState(run, state);
      lastSaved.set(run.claimId, { ...run, ...state });
      wake();
    },
    appendEffect: async (run, applied) => {
      records_ += 1;
      if (records_ === failRecordAt) throw new Error("The disk is full.");
      const hook = beforeRecord;
      beforeRecord = null;
      hook?.();
      await baseStore.appendEffect(run, applied);
    },
  };
  const runsChanged: string[] = [];
  const failureReports: AutomationFailureReport[] = [];
  const withdrawnFailures: Array<{ claimId: string; generation: number }> = [];
  const switchedOff: AutomationSwitchedOff[] = [];
  const errors: Array<{ context: string; error: unknown }> = [];
  const recordWrites: CollectionAutomationsOptions["withRecordWrites"] = async (signal, work) => {
    await options.withRecordWrites?.(signal, events);
    return await work(
      collectionRecordWrites(
        desktopRecordEditContext({
          person: { kind: "human", humanId: "local:test" },
          capture,
          workspaceRoot: root,
          signal,
          withAdapter: async (read) => await read(engine),
          onCaptureSettled: (listener) => {
            if (failures.capture > 0) {
              failures.capture--;
              throw Error("capture offline");
            }
            settleListeners.add(listener);
            return () => settleListeners.delete(listener);
          },
        }),
      ),
    );
  };
  // A new executor over the same engine, files, and saved runs, as after a restart.
  const relayAuthorities = new Map<string, RelayButtonAuthority>();
  let rosterAfterPress: ReachRoster | null = null;
  const makeExecutor = (extra: Partial<CollectionAutomationsOptions> = {}) =>
    new CollectionAutomations({
      resolveRelayedPress: async (id) => {
        const authority = relayAuthorities.get(id);
        if (!authority) throw Error("No accepted relay press.");
        return authority;
      },
      withEngine: async (work) => await work(engine),
      withRecordWrites: recordWrites,
      readText: async (path) => {
        const hook = beforeRead;
        beforeRead = null;
        hook?.();
        try {
          const text = await readFile(join(root, path), "utf8");
          fileReads.set(path, (fileReads.get(path) ?? 0) + 1);
          wake();
          return { text, truncated: false, contentHash: sha256(text) };
        } catch {
          return null;
        }
      },
      writeText: async (path, text, expectedContentHash, automationId) => {
        writtenAs.push({ path, automationId });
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
      roster: async () => {
        rosterCalls += 1;
        const current = roster;
        const hook = beforeRoster;
        beforeRoster = null;
        await hook?.();
        return current;
      },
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
      withdrawFailure: async ({ claimId, generation }) => {
        withdrawnFailures.push({ claimId, generation });
        wake();
      },
      onSwitchedOff: (switched) => {
        switchedOff.push(switched);
        wake();
      },
      onHoldsChanged: () => {
        holdsChanged += 1;
        wake();
      },
      onAutomationsChanged: () => {
        automationsChanged += 1;
        wake();
      },
      groupList: async () =>
        (options.channels ?? []).flatMap((channel) =>
          channel.kind === "channel" ? [{ name: channel.name, slug: channel.slug }] : [],
        ),
      chat: {
        hasMessage: async (id) => messages.some((message) => message.messageId === id),
        directory: async (current, needs) => {
          directoryNeeds.push(needs);
          return chatDirectoryOf(options.channels ?? [], current);
        },
        write: async (_signal, message) => {
          chatWrites += 1;
          await beforeChatWrite?.(message);
          if (!messages.some((written) => written.effectId === message.effectId))
            messages.push(message);
        },
      },
      groupHost: async () => ((options.runsGroupTriggers ?? true) ? 0 : null),
      groupRelayRecord: async () => ({ generation: 0, handover: null }),
      reachRelayRecord: async () => ({ generation: 0, reach: null, everShared: false }),
      requestHost: async () => {
        hostRequests += 1;
      },
      groupMessagesSkipped: async (reason, atMs) => {
        skipNotices.push({ reason, atMs });
      },
      readMessageBody: async (messageId) => options.messageBodies?.[messageId] ?? null,
      postNotice: async (notice, signal) => {
        noticeSignals.push(signal);
        await beforeNotice?.(notice);
        if (!notices.some((sent) => sent.noticeId === notice.noticeId)) notices.push(notice);
      },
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
      onError: (context, error) => {
        errors.push({ context, error });
      },
      withDatasetHost: async () => null,
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
      ...extra,
      // Undo writes through the same seam as the runs, as it does on a desktop.
      withUndoWrites: extra.withUndoWrites ?? extra.withRecordWrites ?? recordWrites,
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
    recordWrites,
    engine,
    records,
    claims,
    journaled,
    authored,
    subscriptions,
    events,
    failures,
    errors,
    runsChanged,
    failureReports,
    withdrawnFailures,
    switchedOff,
    pressEvents,
    relayPress: async (
      host: CollectionAutomations,
      input: Parameters<CollectionAutomations["pressRelayed"]>[0],
      watch: Parameters<CollectionAutomations["pressRelayed"]>[1],
    ) => {
      relayAuthorities.set(input.pressId, {
        workspaceId: "workspace",
        userId: input.pressedBy,
        grantId: "g-ana",
        grantGeneration: 1,
        hostGeneration: 1,
        principals: [],
        confirmed: [],
        automationId: input.automationId,
        collectionPath: input.collectionPath,
        definitionHash: input.definitionHash,
        recordId: input.recordId,
      });
      // These old host-hold tests lose the roster after admission, before the claim drains.
      if (roster.kind === "unknown") {
        rosterAfterPress = roster;
        roster = OWNER;
      }
      return host.pressRelayed(input, watch);
    },
    reportedFailures: () => reportedFailures,
    enabledSaved: (collection: string) => enabledSaved.get(collection) ?? [],
    fileReads: (path: string) => fileReads.get(path) ?? 0,
    writtenAs,
    holdsChanged: () => holdsChanged,
    automationsChanged: () => automationsChanged,
    hostRequests: () => hostRequests,
    relayRecords,
    groupSkips,
    skipNotices,
    rosterCalls: () => rosterCalls,
    expiries: () => expiries,
    lastSaved: (claimId: string) => lastSaved.get(claimId),
    historyPrunes,
    beforeNextRead: (hook: () => void) => {
      beforeRead = hook;
    },
    moveRecord: (record: FakeRecord, name: string) => {
      record.path = `${record.collection}/${name}.md`;
    },
    /**
     * Moves a Collection's folder, as a person's rename does: the engine
     * keeps its collection.yaml's object id, and the watcher reports each
     * file it moved.
     */
    renameCollection: async (from: string, to: string, deliverWatcherEvents = true) => {
      await mkdir(dirname(join(root, to)), { recursive: true });
      await rename(join(root, from), join(root, to));
      const objectId = collections.get(from)!;
      collections.delete(from);
      collections.set(to, objectId);
      for (const record of records.values()) {
        if (record.collection !== from) continue;
        record.collection = to;
        record.path = `${to}/${record.path.slice(from.length + 1)}`;
      }
      if (deliverWatcherEvents)
        executor.handleWatcherEvents(
          ["collection.yaml", "automations.yaml"].flatMap((name) => [
            { operation: "delete" as const, path: `${from}/${name}` },
            { operation: "update" as const, path: `${to}/${name}` },
          ]),
        );
    },
    /** Puts a new Collection with its own object id at a path. */
    addCollection: async (path: string, objectId: string) => {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, "collection.yaml"), SCHEMA);
      collections.set(path, objectId);
    },
    removeCollection: async (path: string) => {
      await rm(join(root, path), { recursive: true });
      collections.delete(path);
      executor.handleWatcherEvents(
        ["collection.yaml", "automations.yaml"].map((name) => ({
          operation: "delete" as const,
          path: `${path}/${name}`,
        })),
      );
    },
    addRecord,
    claim,
    settledClaim,
    until,
    writeAutomations,
    baseStore,
    /** Ends the engine's open of the workspace, or opens it again. */
    localState: { close: () => localState.close(opened), open: () => localState.open(opened) },
    requeue: (claim: AutomationClaim) => {
      pending.push(claim);
    },
    fieldsOf,
    idleDrains: () => idleDrains,
    setRoster: (next: ReachRoster) => {
      roster = next;
    },
    beforeNextRoster: (hook: () => Promise<void>) => {
      beforeRoster = hook;
    },
    failRecordAt: (index: number) => {
      failRecordAt = records_ + index;
    },
    beforeNextRecord: (hook: () => void) => {
      beforeRecord = hook;
    },
    saves: () => saves,
    effectRecords: () => records_,
    occupy: (id: string) => {
      occupied.add(id);
    },
    failOpenAt: (index: number) => {
      failOpenAt = opens + index;
    },
    messages,
    directoryNeeds,
    chatWrites: () => chatWrites,
    beforeChatWrite: (hook: ((message: AutomationChatMessage) => Promise<void>) | null) => {
      beforeChatWrite = hook;
    },
    notices,
    noticeSignals,
    beforeNotice: (hook: ((notice: AutomationNotice) => Promise<void>) | null) => {
      beforeNotice = hook;
    },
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
  const link = { kind: "link", principalId: "p", grantId: "g", grantGeneration: 1 } as const;
  it.each([false, true])(
    "reconciles a saved guest wake without sending it (already posted %s)",
    async (posted) => {
      const w = await world({ automations: { Tasks: tasks } });
      const record = w.addRecord("Tasks", "task", { Status: "Done" });
      const claim = w.claim(id, record, { onBehalfOf: "user-owner" });
      w.beforeChatWrite(async (message) => {
        if (posted) w.messages.push(message);
        throw new AutomationChatSessionWait();
      });
      await w.executor.open();
      await w.until(() => w.events.includes(`released ${claim.claimId}`));
      // Simulate the old executor's saved plan for a guest claim.
      claim.change.sharedAuthor = guest;
      claim.change.onBehalfOf = guest.userId;
      w.beforeChatWrite(null);
      w.executor.sessionChanged();
      await w.settledClaim(claim);
      expect(w.messages).toHaveLength(posted ? 1 : 0);
      expect(w.fieldsOf(record)).toMatchObject({ Note: "saved" });
      expect((await w.executor.runs(id)).runs[0]?.writes[0]?.kind).toBe(
        posted ? "message" : "wake-skipped",
      );
      await w.executor.dispose();
    },
  );

  it.each(["view", "edit"] as const)(
    "checks member %s access at the source folder of a chain",
    async (level) => {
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
                level: level === "view" ? "edit" : "view",
                rules: [
                  ["Source", level],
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
      expect(w.messages).toHaveLength(level === "view" ? 1 : 0);
      await w.executor.dispose();
    },
  );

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

  it.each([true, false])(
    "follows a record write to its original claim (schedule %s)",
    async (schedule) => {
      const w = await world({ automations: { Tasks: tasks } });
      const record = w.addRecord("Tasks", "task", { Status: "Done" });
      const parent = w.claim(
        "collection:Tasks#first",
        record,
        schedule
          ? { kind: "schedule", actorKind: null }
          : { sharedAuthor: guest, onBehalfOf: guest.userId },
      );
      if (schedule) parent.trigger = { key: "schedule:1234" };
      const claim = w.claim(id, record, {
        actorKind: "automation",
        authorOriginId: parent.automationId,
        onBehalfOf: "user-owner",
      });
      claim.depth = 1;
      claim.parentClaimId = parent.claimId;
      await w.executor.open();
      await w.settledClaim(claim);
      expect(w.messages).toHaveLength(schedule ? 1 : 0);
      expect(w.fieldsOf(record)).toMatchObject({ Note: "saved" });
      await w.executor.dispose();
    },
  );
  it.each([
    ["a named grant", { sharedAuthor: guest, onBehalfOf: "guest" }, false],
    ["an Edit link", { sharedAuthor: link }, false],
    ["an unattributed submission", { actorKind: null }, false],
    [
      "the owner's live edit",
      { actorKind: null, liveCursor: 10, authorOriginId: "user-owner" },
      true,
    ],
    [
      "a live guest edit",
      { actorKind: null, liveCursor: 10, authorOriginId: "guest", sharedAuthor: guest },
      false,
    ],
    ["an unverified author", { actorKind: null, authorOriginId: "user-owner" }, false],
    [
      "an incoming webhook",
      { actorKind: "automation", authorOriginId: "webhook:orders", onBehalfOf: "user-owner" },
      false,
    ],
    ["a missing parent", { actorKind: "automation", onBehalfOf: "user-owner" }, false],
    ["the owner", { onBehalfOf: "user-owner" }, true],
    ["the owner's agent", { actorKind: "agent", onBehalfOf: "user-owner" }, true],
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
  describe("Apply saved change", () => {
    const definition =
      "  - id: finish\n    name: Finish\n    when: {field-changed: Status, to: Done}\n    do: [{set: {Note: saved}}]\n";
    const refusedRun = async (
      options: { definition?: string; before?: string[]; failAt?: number } = {},
    ) => {
      const w = await world({ automations: { Tasks: options.definition ?? definition } });
      const before = options.before ?? ["draft"];
      let calls = 0;
      const record = w.addRecord("Tasks", "one", { Status: "Done", Note: "draft" });
      const claim = w.claim("collection:Tasks#finish", record);
      const refused = {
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
      };
      w.engine.sharedFileUpdateStates = async (writes) =>
        writes.map((write) => (write.appendKey.startsWith("write/") ? "not-accepted" : "settled"));
      const input = {
        automationId: claim.automationId,
        claimId: claim.claimId,
        recordId: record.id,
        field: "Note",
      };
      return {
        w,
        record,
        claim,
        input,
        executor: (withUndoWrites = w.recordWrites) => {
          const executor = w.makeExecutor({
            withRecordWrites: async (_signal, work) =>
              work({
                setFields: async () => {
                  const call = calls++;
                  if (call === options.failAt) throw new Error("The shared host is busy.");
                  return {
                    replaced: { Note: before[Math.min(call, before.length - 1)] },
                    kept: {},
                    sharedFileUpdates: {
                      Note: {
                        ...refused,
                        appendKey: call === 0 ? "write/Note" : `write/Note/${call}`,
                      },
                    },
                  };
                },
                create: async () => {
                  throw new Error("No added record");
                },
              }),
            withUndoWrites,
          });
          onTestFinished(() => executor.dispose());
          return executor;
        },
      };
    };

    it("refuses with the reason when the person can no longer edit the shared file", async () => {
      const { w, record, claim, input, executor: make } = await refusedRun();
      const executor = make(async () => {
        throw new Error("The shared file is unavailable. Restore access, then try again.");
      });
      await executor.open();
      await w.settledClaim(claim);

      expect(await executor.applySharedChange(input)).toEqual({
        status: "refused",
        reason: "The shared file is unavailable. Restore access, then try again.",
      });
      expect(w.fieldsOf(record)).toMatchObject({ Note: "draft" });
      expect(await executor.listedRun(claim.automationId, claim.claimId)).toMatchObject({
        sharedSettlementNotAccepted: true,
      });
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

  // A Find may match 500 records, but a run may change only 200 fields, so the
  // full Find only counts.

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

  // Node reports no mode on Windows.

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

  // A broken entry keeps a name of any length. History shows it up to its
  // bound, and the automation's id past that, alone or beside another author.
});

describe("Collection automations that a Group message starts", () => {
  const TRIP: ChatDirectoryChannel = {
    id: "trip",
    name: "Trip",
    slug: "trip",
    kind: "channel",
    type: "posts",
    wireId: "trip",
  };

  const messageClaim = (
    w: Awaited<ReturnType<typeof world>>,
    message: Partial<AutomationClaimMessage> = {},
  ) => {
    const claim = w.claim("collection:Tasks#task", w.addRecord("Tasks", "unused", {}), {
      fields: [],
    });
    claim.recordId = null;
    claim.trigger = { key: "message:m1" };
    claim.change = {
      ...claim.change,
      kind: "message",
      message: {
        id: "m1",
        threadId: "t1",
        groupId: "trip",
        lane: "posts",
        authorKind: "human",
        authorDisplayName: "Ana",
        authorUserId: "user-ana",
        createdAtMs: 1,
        body: "/task Buy tickets",
        ...message,
      },
    };
    return claim;
  };

  it("stops a resumed run whose Group is no longer the one its message came from", async () => {
    const LOG: ChatDirectoryChannel = {
      ...TRIP,
      id: "log",
      name: "Log",
      slug: "log",
      wireId: "log",
    };
    const channels = [TRIP, LOG];
    const relay = [
      "  - id: task",
      "    name: Relay",
      "    when: {group-message: Trip, starts-with: /task}",
      "    do: [{post: 'Asked: {message.body}', group: Log}]",
    ].join("\n");
    const w = await world({ channels, automations: { Tasks: relay } });
    let signedIn = false;
    w.beforeChatWrite(async () => {
      if (!signedIn) throw new AutomationChatSessionWait();
    });
    const claim = messageClaim(w);
    await w.executor.open();
    await w.until(() => w.events.includes(`released ${claim.claimId}`));

    // While the run waited, "Trip" came to name another Group.
    channels[0] = { ...TRIP, id: "trip-2", wireId: "trip-2" };
    signedIn = true;
    w.executor.sessionChanged();
    await w.settledClaim(claim);
    expect(claim).toMatchObject({ state: "failed", error: GROUP_CHANGED_ERROR });
    expect(w.messages).toEqual([]);
  });

  // One of the owner's computers: its host module and executor, wired as main.ts wires them.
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
