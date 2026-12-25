import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import { deferred, type Deferred } from "../testing/deferred";
import type { TransactionalField } from "./transactionalCollectionModel";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import type {
  OfflineCollectionWritesChange,
  PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import {
  NOT_CONFIRMED,
  resetWriteQueuesForTests,
  tableDelivery,
  showTableChanges,
  writeQueueFor,
  type WriteQueueHost,
} from "./transactionalWriteQueue";

const scope = "workspace/collection/table";
const name: TransactionalField = {
  fieldId: "name",
  name: "Name",
  type: "text",
  required: false,
  unique: false,
};
const amount: TransactionalField = {
  fieldId: "amount",
  name: "Amount",
  type: "number",
  required: false,
  unique: false,
};
const member: TransactionalField = {
  fieldId: "member",
  name: "Member",
  type: "text",
  required: true,
  unique: true,
};
const operation = (
  operationId: string,
  kind: DatasetOperation["kind"],
  fieldIds: string[],
): DatasetOperation => ({
  operationId,
  name: operationId,
  label: operationId,
  kind,
  access: "owner",
  readOnly: kind === "read",
  tableId: "table",
  fieldIds,
});
const operations = [
  operation("read", "read", ["name", "amount", "member"]),
  operation("edit", "edit", ["name", "amount"]),
  operation("create", "create", ["name", "amount"]),
  operation("delete", "delete", []),
];
const row = (id: number, version: number) => ({ id, version, values: {} });
const refusal = (words: string) => Object.assign(new Error(words), { code: "operation_refused" });
type Answer = Deferred<{ result: AppBackendJson }>;

type Rules = Partial<
  Pick<
    WriteQueueHost,
    | "primaryKeyFieldId"
    | "revision"
    | "revisionSha256"
    | "fields"
    | "operations"
    | "offline"
    | "allowOfflineQueue"
    | "signedOut"
    | "updateFailed"
    | "offlineHost"
    | "saveChanges"
    | "checkChanges"
    | "onServer"
  >
>;
function host(overrides: Rules = {}) {
  const calls: Array<{ request: TransactionalInvoke; answer: Answer }> = [];
  const invoke = vi.fn((request: TransactionalInvoke) => {
    const answer: Answer = deferred();
    calls.push({ request, answer });
    return answer.promise;
  });
  const given = {
    workspaceId: "workspace",
    datasetId: "collection",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tableName: "People",
    fields: [name, amount, member],
    primaryKeyFieldId: "member" as string | undefined,
    operations,
    offline: false,
    invoke,
    onError: vi.fn(),
    onSettled: vi.fn(),
    confirmed: vi.fn(),
    denied: vi.fn(),
    dropped: vi.fn(() => false),
    unconfirmed: vi.fn(),
    read: vi.fn(),
    describe: vi.fn(),
    ...overrides,
  };
  const inputs = (operationId: string) =>
    calls
      .filter((call) => call.request.operationId === operationId)
      .map((call) => call.request.input);
  return { ...given, calls, inputs };
}
/** This computer's file, which tells `changed` what it holds after each save. */
function keptBy(changed: (entries: readonly PersistedOfflineWrite[]) => void = () => undefined) {
  const file = new Map<string, PersistedOfflineWrite>();
  return async ({ put, remove }: OfflineCollectionWritesChange) => {
    for (const entry of put) file.set(entry.key, entry);
    for (const key of remove) file.delete(key);
    changed([...file.values()]);
    return { notKept: [], gone: [] };
  };
}
const sameEpoch = async () => ({ serverOnline: true, otherEpoch: [], gone: [] });
const shellReports = () => ({ onError: vi.fn(), onSettled: vi.fn(), onNotice: vi.fn() });
function mountShell(workspaceId = "workspace") {
  const reports = shellReports(),
    close = openCollectionChangeShell(workspaceId, reports);
  return { ...reports, admit: () => admitCollectionChanges(workspaceId), close };
}
function openShell(workspaceId = "workspace") {
  const mounted = mountShell(workspaceId);
  mounted.admit();
  return mounted;
}
let shell: ReturnType<typeof openShell>;
beforeEach(() => {
  shell = openShell();
});
function open(given: WriteQueueHost) {
  const queue = writeQueueFor(scope),
    page = queue.page();
  page.sync(given);
  return { queue, page, close: page.open() };
}
const edit = (
  record: { id: number; version: number },
  field: TransactionalField,
  value: AppBackendJson,
) => ({
  kind: "edit" as const,
  record,
  operationId: "edit",
  values: { [field.fieldId]: { value, under: field } },
  label: "Saved the edit",
});
const state = (page: ReturnType<typeof open>["page"], record: number, field: TransactionalField) =>
  page.statuses.get(String(record), field.fieldId)?.state;

afterEach(resetWriteQueuesForTests);

describe("the order changes go in", () => {
  it("drops every change not yet sent when this computer refuses one because the Collection's server is out of reach, says so once, and shows the true values", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    const words =
      "dohc did not save this change. This Collection is read-only until relay.test is reachable.";
    rules.calls[0]!.answer.reject(
      Object.assign(new Error(words), {
        code: "operation_refused",
        refusal: { code: "offline", message: words },
        nothingSent: true,
      }),
    );
    await vi.waitFor(() => expect(queue.size).toBe(0));
    for (const record of ["1", "2"])
      expect(page.statuses.get(record, "name")).toMatchObject({
        state: "refused",
        reason: words,
        stored: true,
      });
    expect(rules.calls).toHaveLength(1);
    expect(rules.onError).toHaveBeenCalledOnce();
    expect(rules.onError).toHaveBeenCalledWith(words, expect.any(Error), null);
    // Nobody said no to these: there was no connection.
    expect(rules.denied).not.toHaveBeenCalled();
  });

  it.each([
    ["was never sent before", false],
    ["may have run", true],
  ])("tells the page of a no from changed rules only for a change that %s", async (_, lost) => {
    const rules = host(),
      { queue, page } = open(rules);
    const id = queue.enqueue(edit(row(1, 2), name, "Alicia"), page);
    if (lost) {
      rules.calls[0]!.answer.reject(new Error("Lost reply"));
      await vi.waitFor(() => expect(state(page, 1, name)).toBe("unconfirmed"));
      queue.retry(id);
    }
    rules.calls
      .at(-1)!
      .answer.reject(
        new Error(
          "DatasetHostError [conflict]: The Collection's rules changed. Its owner must approve this access again.",
        ),
      );
    await vi.waitFor(() => expect(rules.dropped).toHaveBeenCalled());
    expect(rules.denied).toHaveBeenCalledTimes(lost ? 0 : 1);
  });

  it("tells the page of no refusal when the record of a change that may have run is gone", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const newer = queue.enqueue(edit(row(1, 2), name, "Newer"), page);
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("unconfirmed"));
    // An older change to the record comes back from this computer's file, and the person lets it go.
    queue.hydrateOfflineWrites([
      {
        kind: "edit",
        record: { id: 1, key: "1" },
        operationId: "edit",
        values: { amount: { value: 4, under: amount } },
        baseVersion: 1,
        key: "00000000-0000-4000-8000-000000000001",
        label: "Saved the edit",
        undo: false,
        order: 1,
        uncertain: true,
      },
    ]);
    for (const item of queue.attention())
      if (item.kind === "unconfirmed" && item.write.id !== newer) queue.discard(item.write.id);
    queue.retry(newer);
    page.readShown(page.readStarted(), []);
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    expect(rules.calls[1]!.request.operationId).toBe("read");
    rules.calls[1]!.answer.resolve({ result: { rows: [], nextCursor: null } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(rules.dropped).toHaveBeenCalled();
    expect(rules.denied).not.toHaveBeenCalled();
  });

  it("keeps a change that may have run as one dohc could not confirm, with its Try again, when its retry meets a refused connection", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const lost = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("unconfirmed"));
    queue.retry(lost);
    const words =
      "dohc did not save this change. This Collection is read-only until relay.test is reachable.";
    // The refused connection proves only that this try ran nothing: the first may have saved.
    rules.calls[1]!.answer.reject(
      Object.assign(new Error(words), {
        code: "operation_refused",
        refusal: { code: "offline", message: words },
        nothingSent: true,
      }),
    );
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("unconfirmed"));
    expect(queue.size).toBe(1);
    expect(rules.dropped).not.toHaveBeenCalled();
    // The notice says only that dohc could not confirm it, not that it didn't save.
    const [said, cause, retry] = rules.onError.mock.lastCall!;
    expect([said, (cause as Error).message, typeof retry]).toEqual([
      NOT_CONFIRMED,
      NOT_CONFIRMED,
      "function",
    ]);
    queue.retry(lost);
    expect(rules.calls[2]!.request).toEqual(rules.calls[0]!.request);
  });

  it("holds a record's later changes behind one dohc could not confirm, and lets another record's go", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const first = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    expect(rules.calls[1]!.request.input).toEqual({
      id: 2,
      expectedVersion: 4,
      values: { name: "Beatrice" },
    });
    expect([state(page, 1, name), state(page, 1, amount)]).toEqual(["unconfirmed", "waiting"]);
    expect(rules.unconfirmed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: first }),
    );
    rules.calls[1]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(state(page, 2, name)).toBe("pending"));
    queue.retry(first);
    expect(rules.calls[2]!.request).toEqual(rules.calls[0]!.request);
    rules.calls[2]!.answer.resolve({ result: { id: 1, version: 7 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(4));
    expect(rules.calls[3]!.request.input).toEqual({
      id: 1,
      expectedVersion: 7,
      values: { amount: 9 },
    });
  });
});

it("asks a list that shows an offline copy to read a saved change once, though another placement is online", async () => {
  const online = host(),
    offline = host({ offline: true }),
    { queue } = open(online),
    second = open(host());
  queue.enqueue(edit(row(1, 2), name, "Alicia"));
  second.page.sync(offline);
  online.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
  await vi.waitFor(() => expect(offline.read).toHaveBeenCalled());
  // An offline copy can be older than the saved value, so it answers with -1.
  for (let reads = 0; reads < offline.read.mock.calls.length && reads < 5; reads += 1)
    second.page.readShown(-1, []);
  expect(offline.read).toHaveBeenCalledOnce();
  expect(second.page.statuses.get("1", "name")).toMatchObject({ value: "Alicia" });
});

it("leaves the read after a reconnect to the list once an offline copy answered the read of a saved change", async () => {
  const rules = host(),
    { queue, page } = open(rules);
  queue.enqueue(edit(row(1, 2), name, "Alicia"));
  rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
  await vi.waitFor(() => expect(rules.read).toHaveBeenCalledOnce());
  page.readShown(-1, []);
  page.sync(host({ offline: true }));
  page.readShown(-1, []);
  const back = host();
  page.sync(back);
  expect(back.read).not.toHaveBeenCalled();
  page.readShown(page.readStarted(), [row(1, 3)]);
  expect(page.statuses.get("1", "name")).toBeUndefined();
});

describe("the version a record's next change goes with", () => {
  it("gives a read's version, after a receipt with none, to the changes that waited for it and to no change made after", async () => {
    const rules = host(),
      first = open(rules),
      second = open(host());
    first.queue.enqueue(edit(row(1, 1), name, "Alicia"));
    first.queue.enqueue(edit(row(1, 1), name, "Alice"));
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    first.page.readShown(first.page.readStarted(), [row(1, 3)]);
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { name: "Alice" },
    });
    second.queue.enqueue(edit(row(1, 1), amount, 9));
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 4 } });
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(3));
    expect(rules.inputs("edit")[2]).toEqual({ id: 1, expectedVersion: 1, values: { amount: 9 } });
  });
});

describe("Discard", () => {
  it("gives up only a change dohc could not confirm, never sends its request again, and makes the record's next change wait for a read", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const first = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.discard(first);
    expect(queue.find(first)?.state).toBe("sending");
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(first)?.state).toBe("unconfirmed"));
    const [, , retry, identity] = rules.onError.mock.calls[0]!;
    rules.read.mockClear();

    queue.discard(first);
    expect(queue.find(first)).toBeUndefined();
    expect(page.statuses.get("1", "name")).toMatchObject({
      state: "refused",
      value: "Alicia",
      reason:
        "dohc could not confirm this change, and you discarded it. Check the record before you make the change again.",
    });
    expect(rules.onSettled).toHaveBeenCalledExactlyOnceWith(identity);
    expect(rules.read).toHaveBeenCalledOnce();
    queue.retry(first);
    (retry as () => void)();
    expect(rules.calls).toHaveLength(1);

    queue.enqueue(edit(row(1, 2), amount, 9));
    expect(rules.calls).toHaveLength(1);
    page.readShown(page.readStarted(), [row(1, 5)]);
    expect(rules.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 5,
      values: { amount: 9 },
    });
    expect(rules.calls[1]!.request.idempotencyKey).not.toBe(rules.calls[0]!.request.idempotencyKey);
  });
});

describe("while the window shows another workspace", () => {
  it("sends nothing and reports no failure, and goes on when its workspace's shell opens again with no page open", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    const waiting = queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    shell.close();
    close();
    const other = openShell("other");
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(queue.size).toBe(1));
    expect(rules.calls).toHaveLength(1);
    expect(queue.find(waiting)?.state).toBe("queued");
    for (const reports of [shell, other])
      expect([reports.onError, reports.onNotice].map((report) => report.mock.calls.length)).toEqual(
        [0, 0],
      );
    expect(rules.onError).not.toHaveBeenCalled();
    other.close();
    const back = openShell();
    expect(rules.calls[1]!.request.input).toEqual({
      id: 2,
      expectedVersion: 4,
      values: { name: "Beatrice" },
    });
    expect(back.onError).not.toHaveBeenCalled();
    rules.calls[1]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() =>
      expect(back.onNotice.mock.calls.map(([words]) => words)).toEqual([
        "Saved the edit in People",
      ]),
    );
    expect(other.onNotice).not.toHaveBeenCalled();
  });
});

describe("until main has admitted the workspace's session", () => {
  it("sends nothing while the workspace's shell is open, marks nothing unconfirmed, and sends with no page open once main admits it", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    const waiting = queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    shell.close();
    close();
    const back = mountShell();
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(queue.size).toBe(1));
    expect(rules.calls).toHaveLength(1);
    expect(queue.find(waiting)?.state).toBe("queued");
    expect(queue.attention()).toEqual([]);
    expect(back.onError).not.toHaveBeenCalled();
    back.admit();
    expect(rules.calls[1]!.request.input).toEqual({
      id: 2,
      expectedVersion: 4,
      values: { name: "Beatrice" },
    });
    expect(back.onError).not.toHaveBeenCalled();
  });
});

describe("what quitting would lose", () => {
  it("lists a change on its way as one waiting can save, then as one dohc could not confirm, and lets go of it", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const lost = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    const [queued] = queue.atRisk();
    expect(queue.atRisk()).toEqual([
      {
        key: expect.stringMatching(new RegExp(`^tx:[0-9]+:${lost}$`)),
        label: "Name of record 1 in People",
        reason: "dohc has not saved this change yet.",
        settling: true,
      },
    ]);
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("unconfirmed"));
    const [risk] = queue.atRisk();
    expect(risk).toMatchObject({
      key: queued!.key,
      reason: NOT_CONFIRMED,
      settling: false,
    });
    // No other window can have the change of a list that keeps no file, so any workspace can be the open one.
    shell.close();
    queue.atRisk()[0]!.discard!();
    expect(queue.atRisk()).toEqual([]);
    expect(state(page, 1, name)).toBeUndefined();
    expect(rules.calls).toHaveLength(1);
  });
});

describe("owner offline write queue", () => {
  it("queues consecutive offline edits, chains expectedVersion on reconnect, and persists across restarts", async () => {
    const saved: unknown[][] = [];
    const rules = host({
      offline: true,
      allowOfflineQueue: true,
      offlineHost: "relay.test",
      saveChanges: keptBy((entries) => {
        saved.push(entries.map((entry) => ({ key: entry.key, values: entry.values })));
      }),
    });
    const { queue, page } = open(rules);
    queue.hydrateOfflineWrites([]);

    queue.enqueue(edit(row(1, 7), name, "Alicia"));
    queue.enqueue(edit(row(1, 7), amount, 42));
    expect(rules.calls).toHaveLength(0);
    expect(queue.offlineQueuedCount()).toBe(2);
    await vi.waitFor(() => expect(tableDelivery("workspace")).toBe("waiting"));
    expect(tableDelivery("other")).toBeNull();
    showTableChanges("other");
    expect(shell.onError).not.toHaveBeenCalled();
    showTableChanges("workspace");
    expect(shell.onError.mock.lastCall?.[0]).toContain("2 changes to People are waiting");
    expect(rules.calls).toHaveLength(0);
    expect(page.statuses.get("1", "name")).toEqual({
      state: "waiting",
      value: "Alicia",
      reason: "Waiting to sync when relay.test is reachable",
    });
    expect(page.statuses.get("1", "amount")).toEqual({
      state: "waiting",
      value: 42,
      reason: "Waiting to sync when relay.test is reachable",
    });
    await vi.waitFor(() => expect(saved.at(-1)).toHaveLength(2));

    // Reconnect: sends in strict FIFO order and chains version 7 -> 8 -> 9.
    page.sync({ ...rules, offline: false });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(1));
    expect(rules.calls[0]!.request.input).toEqual({
      id: 1,
      expectedVersion: 7,
      values: { name: "Alicia" },
    });
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 8 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    expect(rules.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 8,
      values: { amount: 42 },
    });
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 9 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    await vi.waitFor(() => expect(saved.at(-1)).toEqual([]));
    await vi.waitFor(() => expect(tableDelivery("workspace")).toBeNull());
  });

  it("refuses offline edits cleanly on server version conflict without overwriting another person's newer version", async () => {
    const rules = host({ offline: true, allowOfflineQueue: true, offlineHost: "relay.test" });
    const { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 7), name, "Alicia"));
    queue.enqueue(edit(row(1, 7), amount, 42));

    page.sync({ ...rules, offline: false });
    rules.calls[0]!.answer.reject(refusal("Version conflict."));
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    // Second edit still sends expectedVersion 7 (never advances without a confirmed step).
    expect(rules.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 7,
      values: { amount: 42 },
    });
    rules.calls[1]!.answer.reject(refusal("Version conflict."));
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(tableDelivery("workspace")).toBe("attention");
    showTableChanges("workspace");
    expect(shell.onError.mock.lastCall?.[0]).toContain("did not save 2 changes to People");
    expect(rules.calls).toHaveLength(2);
    expect(page.statuses.get("1", "name")).toMatchObject({
      state: "refused",
      value: "Alicia",
      stored: true,
    });
    expect(page.statuses.get("1", "amount")).toMatchObject({
      state: "refused",
      value: 42,
      stored: true,
    });
  });

  it("preserves sent requests and uncertainty across restarts and marks migrated creates uncertain instead of rebuilding", async () => {
    const snapshots: Array<readonly PersistedOfflineWrite[]> = [];
    const rulesV1 = host({
      offline: true,
      allowOfflineQueue: true,
      revision: 1,
      revisionSha256: "sha-v1",
      saveChanges: keptBy((entries) => {
        snapshots.push(entries);
      }),
      checkChanges: sameEpoch,
    });
    const queue1 = writeQueueFor("uncertain-create-scope");
    const page1 = queue1.page();
    page1.sync(rulesV1);
    const close1 = page1.open();
    queue1.hydrateOfflineWrites([]);

    queue1.enqueue({
      kind: "create",
      record: null,
      operationId: "create",
      values: { name: { value: "Ada", under: name } },
      label: "Created a record",
    });
    await vi.waitFor(() => expect(snapshots.at(-1)).toHaveLength(1));

    // Reconnect and lose the reply while the create is in flight.
    page1.sync({ ...rulesV1, offline: false });
    await vi.waitFor(() => expect(rulesV1.calls).toHaveLength(1));
    const originalRequest = rulesV1.calls[0]!.request;
    rulesV1.calls[0]!.answer.reject(new Error("Connection reset"));
    await vi.waitFor(() => expect(queue1.attention()[0]?.kind).toBe("unconfirmed"));

    // Closing loses nothing once the disk holds the change with its request and its doubt.
    await vi.waitFor(() => expect(queue1.atRisk()).toEqual([]));
    const persisted = snapshots.at(-1)!;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.uncertain).toBe(true);
    expect(persisted[0]!.sentRequest).toEqual(originalRequest);
    close1();

    // Restart on the SAME rules: restores as unconfirmed (no automatic send), and Retry sends the exact original request.
    resetWriteQueuesForTests();
    openShell();
    const rulesSame = host({
      offline: false,
      allowOfflineQueue: true,
      revision: 1,
      revisionSha256: "sha-v1",
      saveChanges: keptBy(),
      checkChanges: sameEpoch,
    });
    const queue2 = writeQueueFor("uncertain-create-same");
    const page2 = queue2.page();
    page2.sync(rulesSame);
    page2.open();
    queue2.hydrateOfflineWrites(persisted);
    expect(tableDelivery("workspace")).toBe("attention");
    expect(rulesSame.calls).toHaveLength(0);
    const unconfirmedItem = queue2.attention()[0];
    expect(unconfirmedItem?.kind).toBe("unconfirmed");
    queue2.retry((unconfirmedItem as { kind: "unconfirmed"; write: { id: number } }).write.id);
    await vi.waitFor(() => expect(rulesSame.calls).toHaveLength(1));
    expect(rulesSame.calls[0]!.request).toEqual(originalRequest);

    // Restart AFTER a rules migration: never sends a rebuilt request with new revisionSha256 + old idempotencyKey;
    // instead reports the create as uncertain under RULES_CHANGED.
    resetWriteQueuesForTests();
    openShell();
    const rulesV2 = host({
      offline: false,
      allowOfflineQueue: true,
      revision: 2,
      revisionSha256: "sha-v2",
      saveChanges: keptBy(),
      checkChanges: sameEpoch,
    });
    const queue3 = writeQueueFor("uncertain-create-migrated");
    const page3 = queue3.page();
    page3.sync(rulesV2);
    page3.open();
    queue3.hydrateOfflineWrites(persisted);
    expect(rulesV2.calls).toHaveLength(0);
    expect(queue3.size).toBe(0);
    expect(queue3.attention()).toEqual([
      expect.objectContaining({
        kind: "record",
        uncertain: true,
      }),
    ]);
  });
});

describe("what a person has seen", () => {
  const stale = () =>
    Object.assign(refusal("This record changed."), { refusal: { code: "stale_record" } });
  const at = (version: number, values: Record<string, AppBackendJson>) => ({
    id: 1,
    version,
    values,
  });
  const seen = (value: AppBackendJson) => ({ seen: { name: value } });

  it("clears the row a kept value left in Notices when another takes its place, or the person lets it go", async () => {
    const given = host(),
      { queue, page } = open(given);
    const clears = [
      () => queue.hold(at(2, {}), name, "Again", "Enter a shorter name."),
      () => queue.atRisk().forEach((risk) => risk.discard?.()),
    ];
    for (const [write, clear] of clears.entries()) {
      queue.enqueue(edit(at(1, {}), name, "Mine"), page);
      given.calls[write]!.answer.reject(stale());
      await vi.waitFor(() => expect(given.onError).toHaveBeenCalledTimes(write + 1));
      given.onSettled.mockClear();
      clear();
      expect(given.onSettled).toHaveBeenCalledWith(given.onError.mock.calls[write]![3]);
    }
  });

  it("says nothing of a refused edit the person has already replaced", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue(edit(at(1, {}), name, "Mine"), page);
    queue.enqueue(edit(at(1, {}), name, "Mine again"), page);
    given.calls[0]!.answer.reject(stale());
    await vi.waitFor(() => expect(given.calls).toHaveLength(2));
    expect(given.onError).not.toHaveBeenCalled();
    expect(given.denied).not.toHaveBeenCalled();
    given.calls[1]!.answer.reject(stale());
    await vi.waitFor(() => expect(given.onError).toHaveBeenCalledOnce());
    expect(given.denied).toHaveBeenCalledOnce();
  });

  it("keeps a refused empty value when a read leaves its field out", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue(edit(at(1, {}), name, null), page);
    given.calls[0]!.answer.reject(stale());
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("refused"));
    page.readShown(page.readStarted(), [at(2, { amount: 1 })]);
    expect(state(page, 1, name)).toBe("refused");
    page.readShown(page.readStarted(), [at(2, { name: null })]);
    expect(state(page, 1, name)).toBeUndefined();
  });

  it("keeps a held value when an older saved page shows the same one", async () => {
    const { queue, page } = open(host());
    queue.hold(at(3, {}), name, "Mine", "This record changed first.", { conflict: true, base: 3 });
    page.readShown(page.readStarted(), [at(1, { name: "Mine" })]);
    expect(state(page, 1, name)).toBe("refused");
    page.readShown(page.readStarted(), [at(4, { name: "Mine" })]);
    expect(state(page, 1, name)).toBeUndefined();
  });

  it("keeps an edit the host refused when an older saved page shows the same value", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue({ ...edit(at(2, {}), name, "Mine"), ...seen("Alice") }, page);
    given.calls[0]!.answer.reject(stale());
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("refused"));
    page.readShown(page.readStarted(), [at(1, { name: "Mine" })]);
    expect(state(page, 1, name)).toBe("refused");
    page.readShown(page.readStarted(), [at(4, { name: "Mine" })]);
    expect(state(page, 1, name)).toBeUndefined();
  });

  it("keeps a refused edit when a saved page at the very version it was sent shows the same value", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue({ ...edit(at(1, {}), name, "Bob"), ...seen("Alice") }, page);
    queue.enqueue({ ...edit(at(1, {}), name, "Alice"), ...seen("Alice") }, page);
    for (const call of [0, 1]) {
      await vi.waitFor(() => expect(given.calls.length).toBeGreaterThan(call));
      given.calls[call]!.answer.reject(stale());
    }
    await vi.waitFor(() => expect(state(page, 1, name)).toBe("refused"));
    page.readShown(page.readStarted(), [at(1, { name: "Alice" })]);
    expect(state(page, 1, name)).toBe("refused");
    page.readShown(page.readStarted(), [at(3, { name: "Alice" })]);
    expect(state(page, 1, name)).toBeUndefined();
  });

  it("keeps an edit a read held back when a saved page from before that read shows the same value", async () => {
    const given = host(),
      { queue, page } = open(given);
    for (const value of ["Mine", "Other", "Mine"])
      queue.enqueue({ ...edit(at(1, {}), name, value), ...seen("Alice") }, page);
    // The first saved, and its receipt gives no version.
    given.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(given.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), [at(3, { name: "Theirs" })]);
    expect(page.statuses.get("1", "name")).toMatchObject({ state: "refused", value: "Mine" });
    page.readShown(page.readStarted(), [at(2, { name: "Mine" })]);
    expect(state(page, 1, name)).toBe("refused");
    page.readShown(page.readStarted(), [at(4, { name: "Mine" })]);
    expect(state(page, 1, name)).toBeUndefined();
  });

  it("does not follow a version it had to read over a value the person never saw", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue({ ...edit(at(1, {}), name, "Mine"), ...seen("Alice") }, page);
    queue.enqueue({ ...edit(at(1, {}), name, "Mine again"), ...seen("Alice") }, page);
    // The first saved, and its receipt gives no version.
    given.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(given.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), [at(3, { name: "Theirs" })]);
    expect(given.calls).toHaveLength(1);
    expect(page.statuses.get("1", "name")).toMatchObject({ state: "refused", conflict: true });
  });

  it("follows that version over what the person's own edit saved", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue({ ...edit(at(1, {}), name, "Mine"), ...seen("Alice") }, page);
    queue.enqueue({ ...edit(at(1, {}), name, "Mine again"), ...seen("Alice") }, page);
    given.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(given.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), [at(2, { name: "Mine" })]);
    await vi.waitFor(() => expect(given.calls).toHaveLength(2));
    expect(given.inputs("edit")[1]).toMatchObject({ expectedVersion: 2 });
  });

  it("knows a value saved here as the person's own, until someone else replaces it", async () => {
    const given = host(),
      { queue, page } = open(given);
    queue.enqueue({ ...edit(at(1, {}), name, "Mine"), ...seen("Alice") }, page);
    given.calls[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.waitFor(() => expect(given.confirmed).toHaveBeenCalled());
    // An editor opened on Alice before the save. A copy still behind shows Alice again.
    expect(page.cell(at(1, { name: "Alice" }), "name", "Alice")).toMatchObject({ unseen: false });
    page.readShown(page.readStarted(), [at(1, { name: "Alice" })]);
    expect(page.cell(at(2, { name: "Mine" }), "name", "Alice")).toMatchObject({ unseen: false });
    // Someone else's change is not theirs, also before the page has read past the save.
    expect(page.cell(at(3, { name: "Theirs" }), "name", "Alice")).toMatchObject({ unseen: true });
    page.readShown(page.readStarted(), [at(3, { name: "Theirs" })]);
    expect(page.cell(at(4, { name: "Mine" }), "name", "Theirs")).toMatchObject({ unseen: true });
  });

  it("sends an edit over a change kept from before dohc started at the version that change was made at", async () => {
    const given = host({ offline: true, allowOfflineQueue: true }),
      { queue, page } = open(given);
    // As one restored from disk, it does not say what its person saw.
    queue.enqueue(edit(at(1, {}), name, "Offline"), page);
    expect(page.cell(at(5, { name: "Theirs" }), "name")).toMatchObject({
      unseen: false,
      version: 1,
    });
  });

  it("carries what the person saw through one kept value after another", () => {
    const given = host(),
      { queue, page } = open(given);
    queue.hold(at(1, {}), name, "x", "Enter a shorter name.", { seen: "Alice" });
    const first = page.cell(at(2, { name: "Theirs" }), "name");
    expect(first).toMatchObject({ unseen: true, seen: "Alice" });
    queue.hold(at(2, {}), name, "y", "Enter a shorter name.", { seen: first.seen });
    expect(page.cell(at(2, { name: "Theirs" }), "name")).toMatchObject({ unseen: true });
    expect(page.cell(at(2, { name: "Alice", amount: 9 }), "name")).toMatchObject({ unseen: false });
  });
});
