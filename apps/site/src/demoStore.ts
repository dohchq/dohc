import type { TimelineEntry } from "../../desktop/src/ipc/bridgeContract";
import type { TransactionalInvoke } from "../../desktop/src/renderer/TransactionalCollectionPage";
import {
  DEMO_COLLECTIONS,
  demoCollectionAt,
  runCollectionOperation,
  type DemoCollection,
  type DemoRecord,
  type DemoRecordChange,
} from "./demoCollection";
import {
  DEMO_PEOPLE,
  postDemoMessage,
  seedDemoChat,
  type DemoChat,
  type DemoPerson,
} from "./demoChat";
import { DEMO_AUTOMATIONS, DEMO_PAGES } from "./demoWorkspace";

type Json = TransactionalInvoke["input"];

export const DEMO_WORKSPACE_ID = "marketing-demo";
// Raise SEED when the seeded workspace changes, so returning visitors start over.
const SEED = 3;
const STORAGE_KEY = "dohc-demo-workspace";
const OLD_STORAGE_KEYS = [
  "dohc-marketing-demo-pages-v3",
  "dohc-marketing-demo-folders-v2",
  "dohc-marketing-demo-guests-v1",
];
export const DEMO_ASSET_DATABASE = "dohc-marketing-demo";
const HISTORY_LIMIT = 200;
const RECEIPT_LIMIT = 100;

export type DemoReply = { result: Json; revision: number; replayed: boolean };

/** Everything in the demo workspace, saved in this browser under one key. */
export type DemoState = {
  seed: number;
  pages: Record<string, string>;
  folders: string[];
  records: Record<string, DemoRecord[]>;
  revisions: Record<string, number>;
  chat: DemoChat;
  history: TimelineEntry[];
  // An app's write by its idempotency key, so a retried write answers again
  // without changing anything twice.
  receipts: Record<string, { request: string; reply: DemoReply }>;
  // How many of the scripted teammate moments this browser has played.
  played: number;
};

const MINUTE = 60_000;
const SETTLE_MS = 10_000;

function fileMoment(
  path: string,
  operation: "write" | "rename" | "delete",
  author: DemoPerson,
  recordedAtMs: number,
  order: number,
  summary?: string,
): TimelineEntry {
  const person = DEMO_PEOPLE[author];
  return {
    kind: "file",
    moment: {
      id: `moment-${order}-${recordedAtMs.toString(36)}`,
      versionId: "main",
      path,
      recordedAtMs,
      operation,
      origin: person.kind === "agent" ? "api" : author === "you" ? "local-file" : "ydoc",
      ...(person.kind === "agent"
        ? { agentAuthorName: person.name }
        : author === "you"
          ? { personAuthorName: person.name }
          : { liveAuthorName: person.name }),
      ...(summary ? { summary } : {}),
      momentOrder: order,
      contentKind: "text",
      byteLength: 0,
    },
  };
}

function seedHistory(now: number): TimelineEntry[] {
  const moments: Array<[string, string, number, DemoPerson]> = [
    ["Started the trip plan", "Trip plan.md", 1440, "you"],
    ["Split the costs", "Budget.md", 120, "sam"],
    ["Made the Trip planner app", "trip-planner/main.tsx", 60, "sam-agent"],
    ["Made the Settle up app", "settle-up/main.tsx", 50, "sam-agent"],
    ["Added the Regaleira tickets", "Days/Day 2 - Sintra.md", 15, "priya"],
    ["Ticked off the Alfama flat", "Trip plan.md", 1, "you"],
  ];
  return moments.map(([summary, path, minutesAgo, author], index) =>
    fileMoment(path, "write", author, now - minutesAgo * MINUTE, index + 1, summary),
  );
}

function seed(now = Date.now()): DemoState {
  return {
    seed: SEED,
    pages: Object.fromEntries(DEMO_PAGES.map((page) => [page.path, page.markdown])),
    folders: [],
    records: Object.fromEntries(
      DEMO_COLLECTIONS.map((collection) => [
        collection.path,
        collection.seed.map((record) => ({ ...record, values: { ...record.values } })),
      ]),
    ),
    revisions: Object.fromEntries(DEMO_COLLECTIONS.map((collection) => [collection.path, 1])),
    chat: seedDemoChat(now),
    history: seedHistory(now),
    receipts: {},
    played: 0,
  };
}

function readSaved(): DemoState | null {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as unknown;
    return saved !== null &&
      typeof saved === "object" &&
      (saved as { seed?: unknown }).seed === SEED
      ? (saved as DemoState)
      : null;
  } catch {
    // A blocked or malformed entry starts the workspace over.
    return null;
  }
}

let state: DemoState | null = null;
let persists = true;
const listeners = new Set<() => void>();

function save(next: DemoState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    persists = false;
  }
}

function current(): DemoState {
  if (state) return state;
  const saved = readSaved();
  if (saved) return (state = saved);
  // A fresh workspace: drop what earlier versions of the demo kept.
  try {
    for (const key of OLD_STORAGE_KEYS) localStorage.removeItem(key);
  } catch {
    persists = false;
  }
  if (typeof indexedDB !== "undefined" && typeof indexedDB.deleteDatabase === "function")
    indexedDB.deleteDatabase(DEMO_ASSET_DATABASE);
  state = seed();
  save(state);
  return state;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function getDemoState(): DemoState {
  return current();
}

export function subscribeDemo(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether this browser keeps the workspace after the tab closes. */
export function demoStorePersists(): boolean {
  current();
  return persists;
}

/**
 * Changes the workspace. It starts from what this browser saved last, so a
 * change in another tab is never overwritten. Once a save fails, this tab's
 * own copy is the workspace. An update that returns its state unchanged
 * writes nothing.
 */
export function commitDemo(update: (state: DemoState) => DemoState): DemoState {
  const latest = (persists && readSaved()) || current();
  const next = update(latest);
  if (next === latest) return next;
  state = next;
  // A tab that stopped saving never writes over what other tabs saved since.
  if (persists) save(next);
  emit();
  return next;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (!persists || (event.key !== STORAGE_KEY && event.key !== null)) return;
    state = null;
    emit();
  });
}

export function withFileMoment(
  next: DemoState,
  path: string,
  operation: "write" | "rename" | "delete",
  author: DemoPerson = "you",
  summary?: string,
): DemoState {
  const now = Date.now();
  const moment = fileMoment(path, operation, author, now, next.history.length + 1, summary);
  // Writes to one page in quick succession settle into one moment.
  const last = next.history.at(-1);
  const settles =
    operation === "write" &&
    last?.kind === "file" &&
    last.moment.operation === "write" &&
    last.moment.path === path &&
    author === "you" &&
    last.moment.personAuthorName === DEMO_PEOPLE.you.name &&
    now - last.moment.recordedAtMs < SETTLE_MS;
  return {
    ...next,
    history: settles
      ? [...next.history.slice(0, -1), moment]
      : [...next.history, moment].slice(-HISTORY_LIMIT),
  };
}

function collectionMoment(
  collection: DemoCollection,
  change: DemoRecordChange,
  revision: number,
  author: DemoPerson,
  app: string | undefined,
): TimelineEntry {
  const now = Date.now();
  const person = DEMO_PEOPLE[author];
  return {
    kind: "collection",
    datasetId: collection.description.datasetId,
    name: collection.description.name,
    sortAtMs: now,
    change: {
      revision,
      operation: change.operation.name,
      callerReference: null,
      recordedAtMs: now,
      approvedRevisionHash: collection.description.revisionSha256,
      changesetBytes: JSON.stringify(change.after ?? change.before).length,
      attachmentCount: 0,
      by: {
        kind: person.kind === "agent" ? "agent" : "person",
        name: person.name,
        ...(app ? { app } : {}),
      },
    },
  };
}

function fieldValue(collection: DemoCollection, record: DemoRecord | null, name: string): Json {
  const field = collection.description.tables
    .find((table) => table.tableId === collection.tableId)
    ?.fields.find((each) => each.name === name);
  return field ? (record?.values[field.fieldId] ?? null) : null;
}

// Runs the Collection's automations, as its automations.yaml says, on one change.
function runAutomations(
  next: DemoState,
  collection: DemoCollection,
  change: DemoRecordChange,
): DemoState {
  let chat = next.chat;
  for (const automation of DEMO_AUTOMATIONS) {
    if (automation.datasetPath !== collection.path || !change.before || !change.after) continue;
    const was = fieldValue(collection, change.before, automation.field);
    const now = fieldValue(collection, change.after, automation.field);
    if (was === automation.to || now !== automation.to) continue;
    const channel = chat.channels.find((each) => each.name === automation.group);
    if (!channel) continue;
    const text = automation.post.replace(/\{record\.(\w+)\}/g, (_match, name: string) =>
      String(fieldValue(collection, change.after, name) ?? ""),
    );
    chat = postDemoMessage(
      chat,
      { channelId: channel.id },
      {
        automation: automation.name,
        // collectionAutomationId in packages/automation-executor.
        automationId: `collection:${collection.description.datasetId}#${automation.id}`,
        collectionPath: automation.path.slice(0, automation.path.lastIndexOf("/")),
      },
      text,
      Date.now(),
    ).chat;
  }
  return chat === next.chat ? next : { ...next, chat };
}

function isRead(collection: DemoCollection, operationId: string): boolean {
  return (
    collection.description.operations.find((operation) => operation.operationId === operationId)
      ?.kind === "read"
  );
}

/**
 * Applies one Collection write to a state: its records, its History row, and
 * any automation post. It throws when the Collection refuses the write.
 */
export function withCollectionWrite(
  latest: DemoState,
  datasetPath: string,
  operationId: string,
  input: Json,
  by: { author?: DemoPerson; app?: string } = {},
): { state: DemoState; reply: DemoReply } {
  const collection = demoCollectionAt(datasetPath);
  const outcome = runCollectionOperation(
    collection.description,
    latest.records[datasetPath] ?? [],
    operationId,
    input,
  );
  const revision = (latest.revisions[datasetPath] ?? 1) + 1;
  let next: DemoState = {
    ...latest,
    records: { ...latest.records, [datasetPath]: [...outcome.records] },
    revisions: { ...latest.revisions, [datasetPath]: revision },
  };
  if (outcome.change) {
    next.history = [
      ...next.history,
      collectionMoment(collection, outcome.change, revision, by.author ?? "you", by.app),
    ].slice(-HISTORY_LIMIT);
    next = runAutomations(next, collection, outcome.change);
  }
  return { state: next, reply: { result: outcome.result, revision, replayed: false } };
}

/**
 * Runs one Collection operation for the table or an app. A write lands with
 * its History row and any automation post in one change. A receipt key
 * answers a repeated write with its first reply.
 */
export function invokeDemoCollection(
  datasetPath: string,
  operationId: string,
  input: Json,
  by: { author?: DemoPerson; app?: string; receipt?: string } = {},
): DemoReply {
  const collection = demoCollectionAt(datasetPath);
  if (isRead(collection, operationId)) {
    const latest = current();
    const outcome = runCollectionOperation(
      collection.description,
      latest.records[datasetPath] ?? [],
      operationId,
      input,
    );
    return {
      result: outcome.result,
      revision: latest.revisions[datasetPath] ?? 1,
      replayed: false,
    };
  }
  const request = JSON.stringify([datasetPath, operationId, input]);
  let reply: DemoReply | null = null;
  commitDemo((latest) => {
    const kept = by.receipt ? latest.receipts[by.receipt] : undefined;
    if (kept) {
      if (kept.request !== request)
        throw new Error("This app used one write key for two different writes.");
      reply = { ...kept.reply, replayed: true };
      return latest;
    }
    const written = withCollectionWrite(latest, datasetPath, operationId, input, by);
    reply = written.reply;
    const next = written.state;
    if (by.receipt) {
      const receipts = Object.entries({ ...next.receipts, [by.receipt]: { request, reply } });
      next.receipts = Object.fromEntries(receipts.slice(-RECEIPT_LIMIT));
    }
    return next;
  });
  return reply!;
}

/**
 * Plays scripted moment `index` once: its changes and the count of moments
 * played land together. A moment that returns null, or one the workspace
 * refuses because the visitor changed its target first, is skipped.
 */
export function playDemoMoment(index: number, play: (state: DemoState) => DemoState | null): void {
  commitDemo((latest) => {
    if (latest.played !== index) return latest;
    let next: DemoState | null = null;
    try {
      next = play(latest);
    } catch {
      // The visitor got there first; the moment is skipped.
    }
    return { ...(next ?? latest), played: index + 1 };
  });
}

/** History newest first, as the desktop's History reads it. */
export function demoTimeline(history: readonly TimelineEntry[]): TimelineEntry[] {
  const at = (entry: TimelineEntry) =>
    entry.kind === "file"
      ? entry.moment.recordedAtMs
      : entry.kind === "collection"
        ? (entry.sortAtMs ?? 0)
        : entry.version.createdAtMs;
  return [...history].sort((left, right) => at(right) - at(left));
}
