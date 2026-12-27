import { expect, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import {
  MAX_OFFLINE_WRITES_PER_TABLE,
  type OfflineCollectionWritesChange,
  type OfflineCollectionWritesSaved,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { accountReports, type ListReports } from "../renderer/accountNotices";
import {
  admitCollectionChanges,
  collectionChangeShell,
  openCollectionChangeShell,
} from "../renderer/collectionChangeShells";
import { hearListAccount, listAccount } from "../renderer/listAccount";
import type { TransactionalField } from "../renderer/transactionalCollectionModel";
import type { TransactionalInvoke } from "../renderer/TransactionalCollectionPage";
import {
  resetWriteQueuesForTests,
  writeQueueFor,
  WriteQueue,
  type WriteQueueHost,
} from "../renderer/transactionalWriteQueue";
import { deferred, type Deferred } from "./deferred";

// The changes of a Collection on a server, from the moment they are made until the server confirms them, over
// dohc closing at any point between. `disk` is what this computer's file holds; `sent` is what left for the server.
export const scope = JSON.stringify(["w", "list", "table"]);
export const name: TransactionalField = {
  fieldId: "name",
  name: "Name",
  type: "text",
  required: false,
  unique: false,
};
export const operations = (["read", "edit", "create", "delete"] as const).map(
  (kind): DatasetOperation => ({
    operationId: kind,
    name: kind,
    label: kind,
    kind,
    access: "owner",
    readOnly: kind === "read",
    tableId: "table",
    fieldIds: kind === "delete" ? [] : ["name"],
  }),
);
export const refused = (code: string, words = code) =>
  Object.assign(new Error(words), {
    code: "operation_refused",
    refusal: { code, message: words },
  });
/** Main's own answer that it sent nothing. The rules of a Collection can refuse with the same code, as `refused` does. */
export const turnedAway = (code: string, words = code) =>
  Object.assign(refused(code, words), { nothingSent: true });
export type Sent = { request: TransactionalInvoke; answer: Deferred<{ result: AppBackendJson }> };

/** One computer, whose file outlives the window. */
export function computer() {
  const disk = new Map<string, PersistedOfflineWrite>(),
    removed = new Set<string>(),
    puts: PersistedOfflineWrite[][] = [];
  let saving: (() => Promise<unknown>) | undefined;
  let notKept: (entry: PersistedOfflineWrite) => string | undefined = () => undefined;
  /** What main hears of each change a window is done with, apart from any save. */
  const letGoOfListChanges = vi.fn(async ({ keys }: { keys: string[] }) => {
    for (const key of keys) removed.add(key);
  });
  vi.stubGlobal("window", { dohcDesktop: { letGoOfListChanges } });
  return {
    disk,
    removed,
    letGoOfListChanges,
    puts,
    entries: () => [...disk.values()],
    /** What each save waits for before it reaches the file. */
    hold: (by?: () => Promise<unknown>) => (saving = by),
    refuse: (by: typeof notKept) => (notKept = by),
    /** Main remembers as many settled changes as it can. It takes no more of them, and keeps and sends nothing new. */
    fill() {
      notKept = () => "full";
      letGoOfListChanges.mockRejectedValue(new Error("full"));
    },
    async save({
      put,
      remove,
    }: OfflineCollectionWritesChange): Promise<OfflineCollectionWritesSaved> {
      await saving?.();
      puts.push(put);
      const left: OfflineCollectionWritesSaved["notKept"] = [];
      for (const key of remove) disk.delete(key);
      for (const entry of put) {
        if (removed.has(entry.key)) continue;
        const reason =
          notKept(entry) ??
          (!disk.has(entry.key) && disk.size >= MAX_OFFLINE_WRITES_PER_TABLE ? "full" : undefined);
        if (reason) left.push({ key: entry.key, reason });
        else disk.set(entry.key, structuredClone(entry));
      }
      return {
        notKept: left,
        gone: put.map(({ key }) => key).filter((key) => removed.has(key)),
      };
    },
  };
}
export type Computer = ReturnType<typeof computer>;

export function windowOn(
  pc: Computer,
  overrides: Partial<WriteQueueHost> = {},
  { table = scope, read = true } = {},
) {
  const sent: Sent[] = [];
  const base = {
    workspaceId: "w",
    datasetId: "list",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tableName: "People",
    fields: [name],
    operations,
    offline: false,
    onServer: true,
    allowOfflineQueue: true,
    saveChanges: (change: OfflineCollectionWritesChange) => pc.save(change),
    checkChanges: vi.fn<NonNullable<WriteQueueHost["checkChanges"]>>(async () => ({
      serverOnline: true,
      otherEpoch: [],
      gone: [],
    })),
    invoke: vi.fn((request: TransactionalInvoke) => {
      const answer: Sent["answer"] = deferred();
      sent.push({ request, answer });
      return answer.promise;
    }),
    onError: vi.fn(),
    onSettled: vi.fn(),
    confirmed: vi.fn(),
    dropped: vi.fn(() => false),
    unconfirmed: vi.fn(),
    read: vi.fn(),
    describe: vi.fn(),
  } satisfies WriteQueueHost;
  const given = { ...base, ...overrides } as typeof base;
  const queue = writeQueueFor(table),
    page = queue.page();
  page.sync(given);
  const leave = page.open(),
    close = () => {
      if (open.delete(close)) leave();
    };
  open.add(close);
  if (read) queue.hydrateOfflineWrites(pc.entries());
  return { ...given, queue, page, sent, close };
}

export const notRemoved = expect.stringContaining("could not remove settled changes"),
  notKept = expect.stringContaining("can't keep changes");

/** The workspace's shell, with what its Notices say of this computer's file. */
export const notices = () => {
  const rows = new Map<string, { words: string; retry: (() => void) | null }>();
  openCollectionChangeShell("w", {
    onError: (words, _, retry, identity = words) => void rows.set(identity, { words, retry }),
    onSettled: (identity) => void rows.delete(identity),
    onNotice: vi.fn(),
  });
  admitCollectionChanges("w");
  const ofFile = () => [...rows].filter(([, { words }]) => words.includes("this computer"));
  return {
    words: () => ofFile().map(([, { words }]) => words),
    /** Every row, whatever it is about. */
    all: () => [...rows.values()].map(({ words }) => words),
    tryAgain() {
      const [identity, { retry }] = ofFile().at(-1)!;
      rows.delete(identity);
      retry!();
    },
    /** The person takes the row away. */
    dismiss: () => void rows.delete(ofFile().at(-1)![0]),
  };
};
export const pageReports = () =>
  accountReports(
    { account: listAccount().account },
    () => collectionChangeShell("w") as ListReports,
  );

export function openSignedOutCopy(
  pc: Computer,
  source: WriteQueueHost,
  overrides: Partial<WriteQueueHost> = {},
) {
  const queue = new WriteQueue(scope, null, true);
  const page = queue.page();
  const host = { ...source, offline: true, signedOut: true, ...overrides };
  page.sync(host);
  const close = page.open();
  queue.hydrateOfflineWrites(pc.entries());
  return { queue, page, host, close };
}

const open = new Set<() => void>();
let changes = 0,
  answers = 0;
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const hear = (account: string | null, more: { expired?: boolean; relay?: string | null } = {}) =>
  hearListAccount(
    // Main names no address while nobody is signed in.
    {
      account,
      expired: false,
      relay: account && "relay.test",
      ...more,
      changes,
      answer: ++answers,
    },
    true,
  );
/** Main says another account is the window's now. Its pages close before anything changes hands, as under the gate. */
export async function become(
  account: string | null,
  more?: Parameters<typeof hear>[1],
): Promise<void> {
  changes++;
  hear(account, more);
  for (const close of open) close();
  await settled();
}
/** Main says something else of the same account, so no page closes. */
export async function stay(...said: Parameters<typeof hear>): Promise<void> {
  hear(...said);
  await settled();
}
/** A sign-in or sign-out begins. Whoever was signed in still is. */
export async function signingIn(): Promise<void> {
  const { account, expired, relay } = listAccount();
  hearListAccount({ account, expired, relay, changes, answer: ++answers }, false);
  await settled();
}
export const openWindow = () => {
  openCollectionChangeShell("w", { onError: vi.fn(), onSettled: vi.fn(), onNotice: vi.fn() });
  admitCollectionChanges("w");
};
/** dohc ends here, with whatever the file holds, and starts again. Main forgets what was removed. */
export const kill = (pc: Computer) => {
  pc.removed.clear();
  resetWriteQueuesForTests();
  openWindow();
};
export const edit = (value: string, record = 1, version = 1) => ({
  kind: "edit" as const,
  record: { id: record, version, values: {} },
  operationId: "edit",
  values: { name: { value, under: name } },
  label: "Saved the edit",
});
export const create = (value: string) => ({
  kind: "create" as const,
  record: null,
  operationId: "create",
  values: { name: { value, under: name } },
  label: "Created a record",
});
export const valuesOf = (entry: { values: Readonly<Record<string, { value: AppBackendJson }>> }) =>
  entry.values.name?.value;
export const seen = (queue: WriteQueue) =>
  queue.attention().map((item) => {
    if (item.kind === "unconfirmed" || item.kind === "waiting")
      return [item.kind, valuesOf(item.write)];
    if (item.kind === "record") return ["record", valuesOf(item), item.uncertain === true];
    return item.kind === "held" ? ["held", item.value, item.uncertain === true] : [item.kind];
  });
/** The request key of a window's first change. */
export const keyOf = (opened: { sent: Sent[] }) => opened.sent[0]!.request.idempotencyKey;
export const canNotKeep = (onError: { mock: { calls: unknown[][] } }) =>
  onError.mock.calls.filter(([words]) => String(words).includes("can't keep"));
export const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
