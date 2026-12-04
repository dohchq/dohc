import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import { shownValue } from "@dohc/collection-views/table";
import { deferred, type Deferred } from "../testing/deferred";
import type { TransactionalField } from "./transactionalCollectionModel";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import {
  hasWriteQueueForTests,
  NOT_CONFIRMED,
  resetWriteQueuesForTests,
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
    "primaryKeyFieldId" | "revision" | "revisionSha256" | "fields" | "operations"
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
  });

  it("shows a cell's saved change, not the value before it, when this computer refuses a later change to it", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), name, "Alina"));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    const words =
      "dohc did not save this change. This Collection is read-only until relay.test is reachable.";
    rules.calls[1]!.answer.reject(
      Object.assign(new Error(words), {
        code: "operation_refused",
        refusal: { code: "offline", message: words },
      }),
    );
    await vi.waitFor(() => expect(queue.size).toBe(0));
    // The page's copy is offline, and a read of it can still give the value from before the saved change.
    page.sync({ ...rules, offline: true });
    page.readShown(page.readStarted(), [row(1, 2)]);
    const before = {
      field: "Name",
      value: "Alice",
      validation: { status: "valid" as const },
      resolvedRelations: [],
    };
    const status = page.statuses.get("1", "name");
    expect(status).toMatchObject({ state: "refused", reason: words });
    expect(shownValue("Name", before, status)?.value).toBe("Alicia");
    // The next edit starts from what was typed.
    expect(shownValue("Name", before, status, true)?.value).toBe("Alina");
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

  it("sends one request at a time, in the order the changes were made", async () => {
    const rules = host(),
      { queue } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      operationId: "delete",
      label: "Deleted the record",
    });
    expect(rules.calls).toHaveLength(1);
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    rules.calls[1]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(3));
    expect(rules.calls.map((call) => call.request.input)).toEqual([
      { id: 1, expectedVersion: 2, values: { name: "Alicia" } },
      { id: 2, expectedVersion: 4, values: { name: "Beatrice" } },
      { id: 1, expectedVersion: 3 },
    ]);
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

describe("the version a record's next change goes with", () => {
  it("is the one its last receipt gave, not one another page's read found since: a change from a page that has not shown that read is refused, not sent over it", async () => {
    const rules = host(),
      first = open(rules),
      second = open(host());
    first.queue.enqueue(edit(row(1, 1), name, "Alicia"));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    first.page.readShown(first.page.readStarted(), [row(1, 3)]);
    second.queue.enqueue(edit(row(1, 2), amount, 9));
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({ id: 1, expectedVersion: 2, values: { amount: 9 } });
  });

  it("is its own page's when someone else's change came between and only another page showed it, even after that page's change is confirmed", async () => {
    const rules = host(),
      first = open(rules),
      second = open(host());
    first.page.readShown(first.page.readStarted(), [row(1, 2)]);
    first.queue.enqueue(edit(row(1, 2), name, "Alicia"));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    second.queue.enqueue(edit(row(1, 1), amount, 9));
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({ id: 1, expectedVersion: 1, values: { amount: 9 } });
  });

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

  it("follows the queue's own changes to a record one after another, from the version each change's page showed", async () => {
    const rules = host(),
      first = open(rules),
      second = open(host());
    first.queue.enqueue(edit(row(1, 1), name, "Alicia"));
    first.queue.enqueue(edit(row(1, 1), amount, 9));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(first.queue.size).toBe(0));
    second.queue.enqueue(edit(row(1, 1), name, "Alice"));
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(3));
    expect(
      rules.inputs("edit").map((input) => (input as { expectedVersion: number }).expectedVersion),
    ).toEqual([1, 2, 3]);
  });

  it("is the one its last receipt gave for a change made before a read showed the record changed since", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    queue.enqueue(edit(row(1, 3), amount, 9));
    page.readShown(page.readStarted(), [row(1, 4), row(2, 4)]);
    rules.calls[1]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(3));
    expect(rules.inputs("edit")[2]).toEqual({ id: 1, expectedVersion: 3, values: { amount: 9 } });
  });

  it("is the version the page showed when the change was made, where that is newer than the last receipt", async () => {
    const rules = host(),
      first = open(rules),
      second = open(host());
    first.queue.enqueue(edit(row(1, 1), name, "Alicia"));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    first.page.readShown(first.page.readStarted(), [row(1, 3)]);
    first.queue.enqueue(edit(row(1, 3), amount, 9));
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({ id: 1, expectedVersion: 3, values: { amount: 9 } });
    second.close();
  });

  it("waits for a page's read when a receipt reports no version, and uses the version that read returns", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    const before = page.readStarted();
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalledOnce());
    // A read that started before the change says nothing of the record's version after it.
    page.readShown(before, [row(1, 2)]);
    expect(rules.calls).toHaveLength(1);
    expect(rules.read).toHaveBeenCalledTimes(2);
    page.readShown(page.readStarted(), [row(1, 6)]);
    expect(rules.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 6,
      values: { amount: 9 },
    });
  });

  it("reads the record by its key when a page's read leaves it out, and drops its changes when it is gone", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    rules.calls[1]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), []);
    expect(rules.inputs("read")).toEqual([
      { limit: 1, filters: [{ fieldId: "member", value: 1 }] },
    ]);
    expect(state(page, 1, amount)).toBe("pending");
    rules.calls[2]!.answer.resolve({ result: { rows: [], nextCursor: null } });
    await vi.waitFor(() => expect(state(page, 1, amount)).toBe("refused"));
    expect(page.statuses.get("1", "amount")).toMatchObject({
      value: 9,
      reason: "This record is no longer in the Collection, so dohc did not save this change.",
    });
    expect(rules.inputs("edit")).toHaveLength(2);
  });

  it("says a change waits, with Try again in Notices, when the read of its record fails, and goes on once it works", async () => {
    const rules = host(),
      { queue, page, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    close();
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.inputs("read")).toHaveLength(1));
    rules.calls[1]!.answer.reject(new Error("Offline"));
    await vi.waitFor(() => expect(shell.onError).toHaveBeenCalledOnce());
    expect(shell.onError.mock.calls[0]).toEqual([
      "dohc could not read record 1 in People, so its changes are waiting.",
      expect.objectContaining({ message: "Offline" }),
      expect.any(Function),
      expect.any(String),
    ]);
    expect(page.statuses.get("1", "amount")).toMatchObject({
      state: "waiting",
      reason: "Waiting for dohc to read this record again",
    });
    expect(queue.attention()).toEqual([
      expect.objectContaining({
        kind: "waiting",
        reason: "Waiting for dohc to read this record again",
      }),
    ]);
    (shell.onError.mock.calls[0]![2] as () => void)();
    rules.calls[2]!.answer.resolve({ result: { rows: [row(1, 8)], nextCursor: null } });
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({ id: 1, expectedVersion: 8, values: { amount: 9 } });
  });

  it("keeps a record blocked when its table's read can't find it by a key, until a page's read returns it", async () => {
    const rules = host({ primaryKeyFieldId: undefined }),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalledOnce());
    page.readShown(page.readStarted(), []);
    expect(rules.calls).toHaveLength(1);
    expect(state(page, 1, amount)).toBe("waiting");
    page.readShown(page.readStarted(), [row(1, 3)]);
    expect(rules.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { amount: 9 },
    });
  });
});

describe("a confirmed value a page's records do not show yet", () => {
  it("goes from every cell once a read that started after it is shown, and is given first for a record that read leaves out", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    rules.calls[1]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    const started = page.readStarted();
    expect(page.statuses.get("2", "name")).toMatchObject({ state: "pending", value: "Beatrice" });
    expect(page.confirmed(started, "2", 4)).toEqual({ values: { name: "Beatrice" }, version: 5 });
    page.readShown(started, [row(1, 3)]);
    expect(state(page, 1, name)).toBeUndefined();
    expect(state(page, 2, name)).toBeUndefined();
    expect(page.confirmed(started, "2", 4)).toEqual({ values: {}, version: 4 });
  });

  it("is given with the version its receipt gave, not one another page's later read of the record found", async () => {
    const rules = host(),
      { queue, page } = open(rules),
      other = open(host());
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    rules.calls[0]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    other.page.readShown(other.page.readStarted(), [row(2, 6)]);
    expect(page.confirmed(page.readStarted(), "2", 4)).toEqual({
      values: { name: "Beatrice" },
      version: 5,
    });
    // A copy of the record that showed another version did not see what the change was made over, and keeps its own.
    expect(page.confirmed(page.readStarted(), "2", 3)).toEqual({
      values: { name: "Beatrice" },
      version: 3,
    });
    queue.enqueue(edit(row(2, 5), name, "Bea"));
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    rules.calls[1]!.answer.resolve({ result: { id: 2, version: 6 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(page.confirmed(page.readStarted(), "2", 4)).toEqual({
      values: { name: "Bea" },
      version: 6,
    });
  });

  it("leaves no step for its record once the record's deletion is confirmed", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    rules.calls[0]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(page.confirmed(page.readStarted(), "2", 4).version).toBe(5);
    queue.enqueue({
      kind: "delete",
      record: row(2, 5),
      operationId: "delete",
      label: "Deleted the record",
    });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    rules.calls[1]!.answer.resolve({ result: { id: 2 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(page.confirmed(page.readStarted(), "2", 4).version).toBe(4);
  });

  it("stays through a read of its record that started before the change was confirmed", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const before = page.readStarted();
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    rules.calls[0]!.answer.resolve({ result: { id: 2, version: 5 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    expect(page.confirmed(before, "2", 4)).toEqual({ values: {}, version: 4 });
    page.readShown(before, [row(2, 4)]);
    expect(state(page, 2, name)).toBe("pending");
    page.readShown(page.readStarted(), [row(2, 5)]);
    expect(state(page, 2, name)).toBeUndefined();
  });
});

describe("a value dohc did not save", () => {
  it("is not kept once a later change to its cell is queued, so the cell ends on the later value", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "first"));
    queue.enqueue(edit(row(1, 2), name, "second"));
    rules.calls[0]!.answer.reject(refusal("No."));
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    expect(page.statuses.get("1", "name")).toMatchObject({ state: "pending", value: "second" });
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), [row(1, 3)]);
    expect(page.statuses.get("1", "name")).toBeUndefined();
    expect(queue.attention()).toEqual([]);
  });

  it("stays the later one when an earlier change to its cell is refused after it", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "sent"));
    queue.hold(row(1, 2), name, "", "Enter Name.");
    rules.calls[0]!.answer.reject(refusal("No."));
    await vi.waitFor(() => expect(rules.onError).toHaveBeenCalled());
    expect(page.statuses.get("1", "name")).toMatchObject({
      state: "refused",
      value: "",
      reason: "Enter Name.",
    });
  });

  it("keeps a refused new record's values when no page's form takes them, and gives them to a form that does", async () => {
    const rules = host(),
      { queue } = open(rules);
    const create = () =>
      queue.enqueue({
        kind: "create",
        record: null,
        operationId: "create",
        values: { name: { value: "Bob", under: name } },
        label: "Created a record",
      });
    const first = create();
    rules.calls[0]!.answer.reject(refusal("Name is taken."));
    await vi.waitFor(() => expect(queue.attention()).toHaveLength(1));
    expect(queue.attention()[0]).toEqual({
      kind: "record",
      id: first,
      values: { name: { value: "Bob", under: name } },
      reason: "The Collection refused this change. Name is taken.",
    });
    expect(rules.dropped).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: first }),
      "The Collection refused this change. Name is taken.",
      true,
    );
    queue.dismissRecord(first);
    rules.dropped.mockReturnValue(true);
    create();
    rules.calls[1]!.answer.reject(refusal("Name is taken."));
    await vi.waitFor(() => expect(rules.dropped).toHaveBeenCalledTimes(2));
    expect(queue.attention()).toEqual([]);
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

  it("keeps nothing of a discarded change whose cell a later change replaced", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const first = queue.enqueue(edit(row(1, 2), name, "first"));
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(first)?.state).toBe("unconfirmed"));
    queue.enqueue(edit(row(1, 2), name, "second"));
    queue.discard(first);
    expect(page.statuses.get("1", "name")).toMatchObject({ state: "pending", value: "second" });
    expect(queue.attention()).toEqual([]);
  });
});

describe("one queue for a table", () => {
  it("is the same queue for every page of the table, tells each of a confirmed change, and asks each to read", async () => {
    const left = host(),
      right = host();
    const a = open(left),
      b = open(right);
    expect(b.queue).toBe(a.queue);
    a.queue.enqueue(edit(row(1, 2), name, "Alicia"));
    expect([state(a.page, 1, name), state(b.page, 1, name)]).toEqual(["pending", "pending"]);
    // Both pages are on one revision, so the request goes through the rules of the page that gave them first.
    expect([left.calls, right.calls].map((calls) => calls.length)).toEqual([1, 0]);
    left.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(left.read).toHaveBeenCalledOnce());
    expect(right.read).toHaveBeenCalledOnce();
    expect(left.confirmed).toHaveBeenCalledOnce();
    expect(right.confirmed).toHaveBeenCalledOnce();
    expect(shell.onNotice).not.toHaveBeenCalled();
    a.page.readShown(a.page.readStarted(), [row(1, 5)]);
    expect([state(a.page, 1, name), state(b.page, 1, name)]).toEqual([undefined, "pending"]);
    // A change from the page that has not read yet goes with the version the confirmed change left, which both pages
    // show. It does not go with what only the other page has read, so the Collection refuses it over what this page never showed.
    b.queue.enqueue(edit(row(1, 2), amount, 9));
    expect(left.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { amount: 9 },
    });
  });

  it("goes on sending with no page open, and reports to the open shell of its workspace", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    close();
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    expect(shell.onNotice).toHaveBeenCalledExactlyOnceWith("Saved the edit in People");
    expect(rules.confirmed).not.toHaveBeenCalled();
    expect(rules.read).not.toHaveBeenCalled();
    rules.calls[1]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(shell.onError).toHaveBeenCalledOnce());
    expect(shell.onError.mock.calls[0]).toEqual([
      "dohc could not confirm the change to People. Open it to check its records.",
      expect.objectContaining({ message: "Lost reply" }),
      expect.any(Function),
      expect.any(String),
    ]);
    expect([rules.onError, rules.onSettled].map((report) => report.mock.calls.length)).toEqual([
      0, 0,
    ]);
    (shell.onError.mock.calls[0]![2] as () => void)();
    expect(rules.calls[2]!.request).toEqual(rules.calls[1]!.request);
    rules.calls[2]!.answer.resolve({ result: { id: 1, version: 4 } });
    await vi.waitFor(() =>
      expect(shell.onSettled).toHaveBeenLastCalledWith(shell.onError.mock.calls[0]![3]),
    );
    expect(shell.onNotice).toHaveBeenCalledTimes(2);
  });

  it("sends nothing from a Notices row while the Collection is offline and no page is open, and sends once a page has it online again", async () => {
    const rules = host(),
      first = open(rules);
    const lost = first.queue.enqueue(edit(row(1, 2), name, "Alicia"));
    first.close();
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(shell.onError).toHaveBeenCalledOnce());
    const retry = shell.onError.mock.calls[0]![2] as () => void;
    const offline = open({ ...rules, offline: true });
    offline.close();
    retry();
    expect(rules.calls).toHaveLength(1);
    expect(first.queue.find(lost)?.state).toBe("unconfirmed");
    open(rules).close();
    retry();
    expect(rules.calls[1]!.request).toEqual(rules.calls[0]!.request);
  });

  it("drops a change its host refuses with no page open because the rules changed elsewhere, and says so in Notices", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(2, 4), name, "Beatrice"));
    close();
    const replaced = () =>
      new Error(
        "Error invoking remote method 'desktop:dataset': DatasetHostError [conflict]: The Collection's rules changed. Its owner must approve this access again.",
      );
    // No page is open to learn the new rules, so the next change goes under the old ones too, and is refused the same way.
    rules.calls[0]!.answer.reject(replaced());
    await vi.waitFor(() => expect(rules.calls).toHaveLength(2));
    rules.calls[1]!.answer.reject(replaced());
    await vi.waitFor(() => expect(shell.onError).toHaveBeenCalledTimes(2));
    for (const call of shell.onError.mock.calls)
      expect(call).toEqual([
        "The rules of People changed, so dohc did not save the change. Open it to check its records.",
        expect.any(Error),
        null,
      ]);
    expect(queue.size).toBe(0);
    const again = open(rules);
    expect([state(again.page, 1, name), state(again.page, 2, name)]).toEqual([
      "refused",
      "refused",
    ]);
  });

  it("drops a change its host refuses for replaced rules, and asks each open page to describe the Collection again", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    rules.calls[0]!.answer.reject(
      new Error(
        "Error invoking remote method 'desktop:dataset': DatasetHostError [conflict]: The Collection's rules changed. Its owner must approve this access again.",
      ),
    );
    await vi.waitFor(() => expect(rules.describe).toHaveBeenCalledOnce());
    expect(page.statuses.get("1", "name")).toMatchObject({ state: "refused", value: "Alicia" });
    expect(rules.onError).toHaveBeenCalledExactlyOnceWith(
      "The Collection's rules changed. Check the records before making another change.",
      expect.any(Error),
      null,
    );
    queue.enqueue(edit(row(1, 2), amount, 9));
    expect(rules.calls).toHaveLength(1);
  });

  it("leaves the list of queues once no page is open and it holds no change and no value", async () => {
    const rules = host(),
      first = open(rules);
    expect(hasWriteQueueForTests(scope)).toBe(true);
    first.close();
    expect(hasWriteQueueForTests(scope)).toBe(false);

    const second = open(rules);
    expect(second.queue).not.toBe(first.queue);
    second.queue.enqueue(edit(row(1, 2), name, "Alicia"));
    second.close();
    expect(hasWriteQueueForTests(scope)).toBe(true);
    expect(writeQueueFor(scope)).toBe(second.queue);
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(hasWriteQueueForTests(scope)).toBe(false));

    const third = open(rules);
    third.close();
    third.queue.hold(
      row(1, 2),
      name,
      "typed",
      "This edit was still open, so dohc did not save it.",
    );
    expect(writeQueueFor(scope)).toBe(third.queue);
    third.queue.dismiss("1", "name");
    expect(hasWriteQueueForTests(scope)).toBe(false);
  });

  it("drops a request sent under old rules when a page gives new ones, and checks an unsent change against them when it goes", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    const sent = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(2, 4), amount, 9));
    const next = { ...rules, revision: 2, revisionSha256: "b".repeat(64), fields: [name, member] };
    page.sync(next);
    queue.rulesChanged();
    expect(queue.find(sent)).toBeUndefined();
    expect(page.statuses.get("1", "name")).toMatchObject({ state: "refused", value: "Alicia" });
    expect(page.statuses.get("2", "amount")).toMatchObject({
      state: "refused",
      reason: "This field was removed, so dohc did not save this value.",
    });
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    expect(rules.confirmed).not.toHaveBeenCalled();
    expect(rules.calls).toHaveLength(1);
  });
});

describe("the rules of a table open at two revisions", () => {
  const tags: TransactionalField = {
    fieldId: "tags",
    name: "Tags",
    type: "text",
    required: false,
    unique: false,
  };
  const revised = (): Rules => ({
    revision: 2,
    revisionSha256: "b".repeat(64),
    fields: [name, member, tags],
    operations: [
      operation("read", "read", ["name", "member", "tags"]),
      operation("edit", "edit", ["name", "tags"]),
      operation("create", "create", ["name"]),
      operation("delete", "delete", []),
    ],
  });

  it("keeps the newer revision's rules when the page on the older one draws again, so an edit to a field only the newer one has still sends", async () => {
    const old = host(),
      next = host(revised());
    const a = open(old),
      b = open(next);
    a.page.sync(old);
    b.queue.enqueue(edit(row(1, 2), tags, "vip"), b.page);
    expect(next.calls).toHaveLength(1);
    expect(next.calls[0]!.request).toMatchObject({
      revision: 2,
      revisionSha256: "b".repeat(64),
      input: { id: 1, expectedVersion: 2, values: { tags: "vip" } },
    });
    expect(state(b.page, 1, tags)).toBe("pending");
    a.queue.enqueue(edit(row(2, 4), amount, 9), a.page);
    next.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(state(a.page, 2, amount)).toBe("refused"));
    expect(a.page.statuses.get("2", "amount")).toMatchObject({
      value: 9,
      reason: "This field was removed, so dohc did not save this value.",
    });
    expect([old.calls, next.calls].map((calls) => calls.length)).toEqual([0, 1]);
  });

  it("keeps the newer rules once only the page on the older revision is open, until that page has the newer revision too", async () => {
    const old = host(),
      next = host(revised());
    const a = open(old),
      b = open(next);
    b.close();
    a.page.sync(old);
    a.queue.enqueue(edit(row(1, 2), name, "Alicia"), a.page);
    expect(next.calls[0]!.request).toMatchObject({
      revision: 2,
      input: { id: 1, expectedVersion: 2, values: { name: "Alicia" } },
    });
    expect(old.calls).toHaveLength(0);
    const caught = host(revised());
    a.page.sync(caught);
    a.queue.enqueue(edit(row(2, 4), tags, "vip"), a.page);
    next.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(caught.calls).toHaveLength(1));
    expect(caught.calls[0]!.request).toMatchObject({
      revision: 2,
      input: { id: 2, expectedVersion: 4, values: { tags: "vip" } },
    });
    expect(old.calls).toHaveLength(0);
  });

  it("lets the page that gave the rules change them, and no page on an older revision", () => {
    const old = host(),
      next = host(revised());
    const a = open(old),
      b = open(next);
    b.page.sync({ ...next, offline: true });
    // An offline copy refuses a change at once and keeps nothing to send later.
    b.queue.enqueue(edit(row(1, 2), name, "Alicia"), b.page);
    expect(b.page.statuses.get("1", "name")).toMatchObject({
      state: "refused",
      reason:
        "dohc did not save this change. This Collection is read-only until it is back online.",
    });
    a.page.sync(old);
    b.queue.enqueue(edit(row(2, 4), name, "Bea"), b.page);
    expect(state(b.page, 2, name)).toBe("refused");
    b.page.sync(next);
    b.queue.enqueue(edit(row(3, 1), name, "Cy"), b.page);
    expect([old.calls, next.calls].map((calls) => calls.length)).toEqual([0, 1]);
  });
});

describe("a read of one record that a newer read has answered", () => {
  it.each([
    ["an older version of the record", { rows: [row(1, 3)], nextCursor: null }],
    ["no record", { rows: [], nextCursor: null }],
  ])("changes nothing when it returns %s", async (_returned, answer) => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), []);
    expect(rules.inputs("read")).toHaveLength(1);
    page.readShown(page.readStarted(), [row(1, 8)]);
    expect(rules.inputs("edit")).toHaveLength(1);
    rules.calls[1]!.answer.resolve({ result: answer });
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({ id: 1, expectedVersion: 8, values: { amount: 9 } });
    expect(state(page, 1, amount)).toBe("pending");
    expect(queue.attention()).toEqual([]);
  });
});

describe("a new record the Collection refuses while two pages are open", () => {
  const create = (queue: ReturnType<typeof open>["queue"], from: ReturnType<typeof open>["page"]) =>
    queue.enqueue(
      {
        kind: "create",
        record: null,
        operationId: "create",
        values: { name: { value: "Bob", under: name } },
        label: "Created a record",
      },
      from,
    );
  const REFUSED = "The Collection refused this change. Name is taken.";

  it.each([
    ["first", 0],
    ["second", 1],
  ] as const)("tells the %s page, which made it, and not the other", async (_which, maker) => {
    const hosts = [host(), host()];
    // Each page would take the record: the one that made it into its open form, the other into a form it opens again.
    for (const given of hosts) given.dropped.mockReturnValue(true);
    const views = hosts.map((given) => open(given));
    const id = create(views[0]!.queue, views[maker]!.page);
    hosts[0]!.calls[0]!.answer.reject(refusal("Name is taken."));
    await vi.waitFor(() =>
      expect(hosts[maker]!.dropped).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id }),
        REFUSED,
        true,
      ),
    );
    expect(hosts[1 - maker]!.dropped).not.toHaveBeenCalled();
    expect(views[0]!.queue.attention()).toEqual([]);
  });

  it("keeps the record in the list when the page that made it can't show it, and offers it to no other page", async () => {
    const left = host(),
      right = host();
    right.dropped.mockReturnValue(true);
    const a = open(left);
    open(right);
    const id = create(a.queue, a.page);
    left.calls[0]!.answer.reject(refusal("Name is taken."));
    await vi.waitFor(() =>
      expect(a.queue.attention()).toEqual([
        { kind: "record", id, values: { name: { value: "Bob", under: name } }, reason: REFUSED },
      ]),
    );
    expect(left.dropped).toHaveBeenCalledOnce();
    expect(right.dropped).not.toHaveBeenCalled();
  });

  it("offers it to the other page once the page that made it has closed", async () => {
    const left = host(),
      right = host();
    right.dropped.mockReturnValue(true);
    const a = open(left);
    open(right);
    const id = create(a.queue, a.page);
    a.close();
    left.calls[0]!.answer.reject(refusal("Name is taken."));
    await vi.waitFor(() =>
      expect(right.dropped).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id }),
        REFUSED,
        true,
      ),
    );
    expect(left.dropped).not.toHaveBeenCalled();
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
      expect(back.onNotice).toHaveBeenCalledExactlyOnceWith("Saved the edit in People"),
    );
    expect(other.onNotice).not.toHaveBeenCalled();
  });

  it("files one row in Notices, with Try again, for a table whose change could not be confirmed meanwhile", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const lost = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    shell.close();
    close();
    rules.calls[0]!.answer.reject(
      new Error("Collection changes stopped because this window changed workspaces."),
    );
    await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
    expect(shell.onError).not.toHaveBeenCalled();
    const back = openShell();
    expect(back.onError).toHaveBeenCalledExactlyOnceWith(
      "dohc could not confirm a change to People. Another change is waiting. Open it to check its records.",
      expect.any(Error),
      expect.any(Function),
      expect.any(String),
      false,
      expect.any(Function),
    );
    const [, , retry, identity] = back.onError.mock.calls[0]!;
    // Try again sends the exact request, and the row goes once nothing needs the person.
    (retry as () => void)();
    expect(rules.calls[1]!.request).toEqual(rules.calls[0]!.request);
    expect(back.onSettled).toHaveBeenCalledWith(identity);
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(rules.calls).toHaveLength(3));
    expect(rules.calls[2]!.request.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { amount: 9 },
    });
  });

  it("files a row with no Try again for a table that holds only values dohc did not save, in its own workspace's Notices", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    shell.close();
    close();
    const other = openShell("other");
    rules.calls[0]!.answer.reject(refusal("No."));
    await vi.waitFor(() => expect(queue.attention()).toHaveLength(1));
    expect(
      [shell, other].map((reports) =>
        [reports.onError, reports.onNotice, reports.onSettled].map(
          (report) => report.mock.calls.length,
        ),
      ),
    ).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    other.close();
    const back = openShell();
    expect(back.onError).toHaveBeenCalledExactlyOnceWith(
      "dohc did not save a change to People. Open it to check its records.",
      expect.any(Error),
      null,
      expect.any(String),
      false,
      expect.any(Function),
    );
    expect(other.onError).not.toHaveBeenCalled();
    queue.dismiss("1", "name");
    expect(back.onSettled).toHaveBeenCalledExactlyOnceWith(back.onError.mock.calls[0]![3]);
  });

  it("files no row for a table whose changes only wait to be sent", () => {
    const rules = host(),
      { queue, close } = open(rules);
    shell.close();
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    close();
    expect(rules.calls).toHaveLength(0);
    const back = openShell();
    expect(back.onError).not.toHaveBeenCalled();
    expect(rules.calls).toHaveLength(1);
  });

  it("keeps the table's row in Notices after its Try again, for the value dohc did not save, until the person clears that value", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const lost = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.hold(row(2, 4), name, "typed", "This edit was still open, so dohc did not save it.");
    shell.close();
    close();
    rules.calls[0]!.answer.reject(
      new Error("Collection changes stopped because this window changed workspaces."),
    );
    await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
    const back = openShell();
    expect(back.onError).toHaveBeenCalledExactlyOnceWith(
      "dohc could not confirm a change to People, and did not save 1 more. Open it to check its records.",
      expect.any(Error),
      expect.any(Function),
      expect.any(String),
      false,
      expect.any(Function),
    );
    const [, , retry, identity] = back.onError.mock.calls[0]!;
    // Try again sends the change. The row stays, changed where it stands, for the value that still needs the person.
    (retry as () => void)();
    expect(rules.calls[1]!.request).toEqual(rules.calls[0]!.request);
    expect(back.onError).toHaveBeenLastCalledWith(
      "dohc did not save a change to People. Open it to check its records.",
      expect.any(Error),
      null,
      identity,
      true,
      expect.any(Function),
    );
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() =>
      expect(back.onNotice).toHaveBeenCalledExactlyOnceWith("Saved the edit in People"),
    );
    expect(back.onError).toHaveBeenCalledTimes(2);
    expect(back.onSettled).not.toHaveBeenCalledWith(identity);
    // The row goes once nothing needs the person.
    queue.dismiss("2", "name");
    expect(back.onSettled).toHaveBeenCalledWith(identity);
  });

  it("leaves the table's row gone once the person dismissed it, and files it again when the workspace opens again", () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.hold(row(1, 2), name, "typed", "This edit was still open, so dohc did not save it.");
    queue.hold(row(2, 4), name, "typed", "This edit was still open, so dohc did not save it.");
    shell.close();
    close();
    const back = openShell();
    expect(back.onError).toHaveBeenCalledTimes(1);
    expect(back.onError.mock.calls[0]![0]).toBe(
      "dohc did not save 2 changes to People. Open it to check its records.",
    );
    (back.onError.mock.calls[0]![5] as () => void)();
    queue.dismiss("1", "name");
    expect(back.onError).toHaveBeenCalledTimes(1);
    expect(back.onSettled).not.toHaveBeenCalled();
    // The workspace opens again, and the value that still needs the person has its row.
    back.close();
    const again = openShell();
    expect(again.onError).toHaveBeenCalledTimes(1);
    expect(again.onError.mock.calls[0]![0]).toBe(
      "dohc did not save a change to People. Open it to check its records.",
    );
  });

  it("leaves a change out of the table's row once it has a row of its own, so a change that fails again is said once", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const lost = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.hold(row(2, 4), name, "typed", "This edit was still open, so dohc did not save it.");
    shell.close();
    close();
    rules.calls[0]!.answer.reject(
      new Error("Collection changes stopped because this window changed workspaces."),
    );
    await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
    const back = openShell();
    (back.onError.mock.calls[0]![2] as () => void)();
    rules.calls[1]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
    expect(back.onError.mock.calls.map(([words]) => words)).toEqual([
      "dohc could not confirm a change to People, and did not save 1 more. Open it to check its records.",
      "dohc did not save a change to People. Open it to check its records.",
      "dohc could not confirm the change to People. Open it to check its records.",
    ]);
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

  it("admits only the open shell, when the shell's effects run twice as in development, and stops sending when the admission ends", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    shell.close();
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    close();
    const first = mountShell();
    first.close();
    const second = mountShell();
    first.close();
    expect(rules.calls).toHaveLength(0);
    const end = second.admit();
    expect(rules.calls).toHaveLength(1);
    expect(second.onError).not.toHaveBeenCalled();
    rules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() =>
      expect(second.onNotice).toHaveBeenCalledExactlyOnceWith("Saved the edit in People"),
    );
    end();
    const next = writeQueueFor(scope),
      page = next.page();
    page.sync(rules);
    const closeNext = page.open();
    next.enqueue(edit(row(2, 4), name, "Beatrice"));
    closeNext();
    expect(rules.calls).toHaveLength(1);
    second.admit();
    expect(rules.calls).toHaveLength(2);
    expect(first.onError).not.toHaveBeenCalled();
    expect(second.onError).not.toHaveBeenCalled();
  });
});

describe("a record the queue can't read by a key", () => {
  const LOOK_UP =
    "dohc could not look up record 1 in People, so its changes are waiting. Open People and find the record.";

  it("says in Notices that the record's changes wait, when main admits the workspace with no page open", async () => {
    const rules = host({ primaryKeyFieldId: undefined }),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    shell.close();
    close();
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(queue.size).toBe(1));
    const back = openShell();
    expect(rules.calls).toHaveLength(1);
    // No Try again: only a page's read can return the record.
    expect(back.onError).toHaveBeenCalledExactlyOnceWith(
      LOOK_UP,
      expect.any(Error),
      null,
      expect.any(String),
    );
    expect(queue.attention()).toEqual([
      expect.objectContaining({
        kind: "waiting",
        reason: "Waiting for dohc to read this record again",
      }),
    ]);
    const again = open(rules);
    again.page.readShown(again.page.readStarted(), [row(1, 6)]);
    expect(rules.calls[1]!.request.input).toEqual({
      id: 1,
      expectedVersion: 6,
      values: { amount: 9 },
    });
    expect(rules.onSettled).toHaveBeenCalledWith(back.onError.mock.calls[0]![3]);
  });

  it("says so too when a receipt reports no version after the table's page closed", async () => {
    const rules = host({ primaryKeyFieldId: undefined }),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    close();
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(shell.onError).toHaveBeenCalledOnce());
    expect(shell.onError.mock.calls[0]).toEqual([
      LOOK_UP,
      expect.any(Error),
      null,
      expect.any(String),
    ]);
    expect(rules.calls).toHaveLength(1);
  });

  it("says so in Notices when the page that showed the record's changes waiting closes", async () => {
    const rules = host({ primaryKeyFieldId: undefined }),
      { queue, page, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalledOnce());
    page.readShown(page.readStarted(), []);
    expect(state(page, 1, amount)).toBe("waiting");
    expect([rules.onError, shell.onError].map((report) => report.mock.calls.length)).toEqual([
      0, 0,
    ]);
    close();
    expect(shell.onError).toHaveBeenCalledExactlyOnceWith(
      LOOK_UP,
      expect.any(Error),
      null,
      expect.any(String),
    );
  });

  it("counts a record whose read failed while the window showed another workspace in the table's row, with Try again", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue(edit(row(1, 2), amount, 9));
    close();
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.inputs("read")).toHaveLength(1));
    shell.close();
    rules.calls[1]!.answer.reject(
      new Error("Collection changes stopped because this window changed workspaces."),
    );
    await vi.waitFor(() => expect(queue.attention()).toHaveLength(1));
    expect(shell.onError).not.toHaveBeenCalled();
    const back = openShell();
    expect(back.onError).toHaveBeenCalledExactlyOnceWith(
      "A change to People is waiting. Open it to check its records.",
      expect.any(Error),
      expect.any(Function),
      expect.any(String),
      false,
      expect.any(Function),
    );
    (back.onError.mock.calls[0]![2] as () => void)();
    rules.calls[2]!.answer.resolve({ result: { rows: [row(1, 8)], nextCursor: null } });
    await vi.waitFor(() => expect(rules.inputs("edit")).toHaveLength(2));
    expect(rules.inputs("edit")[1]).toEqual({ id: 1, expectedVersion: 8, values: { amount: 9 } });
    expect(back.onSettled).toHaveBeenCalledWith(back.onError.mock.calls[0]![3]);
  });
});

describe("a deletion that did not happen", () => {
  const RULES_CHANGED =
    "The Collection's rules changed before dohc confirmed this change. Check the record, then make the change again.";
  const replaced = () =>
    new Error(
      "Error invoking remote method 'desktop:dataset': DatasetHostError [conflict]: The Collection's rules changed. Its owner must approve this access again.",
    );

  it.each([
    [
      "the Collection refuses it",
      () => refusal("Paid records stay."),
      "The Collection refused this change. Paid records stay.",
    ],
    ["its host refuses it for replaced rules", replaced, RULES_CHANGED],
  ])(
    "is kept when %s with no page and no shell open, and the table's row counts and names it when the window returns",
    async (_when, cause, reason) => {
      const rules = host(),
        { queue, close } = open(rules);
      const gone = queue.enqueue({
        kind: "delete",
        record: row(1, 2),
        name: "Alice",
        operationId: "delete",
        label: "Deleted the record",
      });
      shell.close();
      close();
      rules.calls[0]!.answer.reject(cause());
      await vi.waitFor(() =>
        expect(queue.attention()).toEqual([
          { kind: "deletion", id: gone, recordId: 1, name: "Alice", reason },
        ]),
      );
      expect(shell.onError).not.toHaveBeenCalled();
      expect(writeQueueFor(scope)).toBe(queue);
      const back = openShell();
      expect(back.onError).toHaveBeenCalledExactlyOnceWith(
        "dohc did not delete Alice from People. Open it to check its records.",
        expect.any(Error),
        null,
        expect.any(String),
        false,
        expect.any(Function),
      );
      queue.dismissDeletion(gone);
      expect(back.onSettled).toHaveBeenCalledExactlyOnceWith(back.onError.mock.calls[0]![3]);
      expect(hasWriteQueueForTests(scope)).toBe(false);
    },
  );

  it("is not claimed for a deletion whose first try got no answer, when Try again is refused for replaced rules", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const gone = queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    close();
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(gone)?.state).toBe("unconfirmed"));
    queue.retry(gone);
    // The host checks the rules before it looks for the first try's receipt, so this answer says nothing of the first try.
    rules.calls[1]!.answer.reject(replaced());
    await vi.waitFor(() => expect(queue.find(gone)).toBeUndefined());
    expect(queue.attention()).toEqual([]);
    expect(shell.onError).toHaveBeenLastCalledWith(
      "The rules of People changed before dohc could confirm a change. Open it to check its records.",
      expect.any(Error),
      null,
    );
    expect(
      shell.onError.mock.calls.some(([words]) => String(words).includes("did not delete")),
    ).toBe(false);
  });

  it("is still claimed when the Collection refuses Try again after a first try with no answer, since the host looks for the first try's receipt before it refuses", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const gone = queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    close();
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(gone)?.state).toBe("unconfirmed"));
    queue.retry(gone);
    rules.calls[1]!.answer.reject(refusal("Paid records stay."));
    await vi.waitFor(() =>
      expect(queue.attention()).toEqual([
        {
          kind: "deletion",
          id: gone,
          recordId: 1,
          name: "Alice",
          reason: "The Collection refused this change. Paid records stay.",
        },
      ]),
    );
  });

  it.each([
    [
      "an edit",
      (queue: ReturnType<typeof open>["queue"]) => queue.enqueue(edit(row(1, 2), name, "Alicia")),
      "held",
    ],
    [
      "a new record",
      (queue: ReturnType<typeof open>["queue"]) =>
        queue.enqueue({
          kind: "create",
          record: null,
          operationId: "create",
          values: { name: { value: "Bob", under: name } },
          label: "Created a record",
        }),
      "record",
    ],
  ] as const)(
    "says dohc could not confirm %s whose first try got no answer and whose Try again is refused for replaced rules, never that it did not save it",
    async (_what, make, kind) => {
      const rules = host(),
        { queue, close } = open(rules);
      const lost = make(queue);
      close();
      rules.calls[0]!.answer.reject(new Error("Lost reply"));
      await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
      queue.retry(lost);
      rules.calls[1]!.answer.reject(replaced());
      await vi.waitFor(() => expect(queue.find(lost)).toBeUndefined());
      expect(queue.attention()).toEqual([
        expect.objectContaining({ kind, reason: RULES_CHANGED, uncertain: true }),
      ]);
      shell.close();
      const back = openShell();
      expect(back.onError).toHaveBeenCalledTimes(1);
      expect(back.onError.mock.calls[0]![0]).toBe(
        "dohc could not confirm a change to People. Open it to check its records.",
      );
      expect(back.onError.mock.calls[0]![2]).toBeNull();
    },
  );

  it("says the same of a change the person discarded, and counts a value dohc certainly did not save apart from it", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const lost = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.hold(row(2, 4), name, "typed", "This edit was still open, so dohc did not save it.");
    close();
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
    queue.discard(lost);
    expect(
      queue
        .attention()
        .map((item) => [item.kind, "recordId" in item && item.recordId, "uncertain" in item]),
    ).toEqual([
      ["held", 2, false],
      ["held", 1, true],
    ]);
    shell.close();
    const back = openShell();
    expect(back.onError.mock.calls[0]![0]).toBe(
      "dohc could not confirm a change to People, and did not save 1 more. Open it to check its records.",
    );
  });

  it("is named by its record's id when the page gave no name, counted with the others, and replaced by a new deletion of its record", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    queue.enqueue({
      kind: "delete",
      record: row(2, 4),
      operationId: "delete",
      label: "Deleted the record",
    });
    queue.hold(row(3, 1), name, "typed", "This edit was still open, so dohc did not save it.");
    shell.close();
    close();
    rules.calls[0]!.answer.reject(refusal("No."));
    await vi.waitFor(() => expect(rules.calls).toHaveLength(1));
    await vi.waitFor(() =>
      expect(queue.attention().filter((item) => item.kind === "deletion")).toHaveLength(1),
    );
    const back = openShell();
    expect(back.onError).toHaveBeenCalledExactlyOnceWith(
      "dohc did not save a change to People, and did not delete Alice. Open it to check its records.",
      expect.any(Error),
      null,
      expect.any(String),
      false,
      expect.any(Function),
    );
    rules.calls[1]!.answer.reject(refusal("No."));
    await vi.waitFor(() =>
      expect(back.onError).toHaveBeenLastCalledWith(
        "dohc did not save a change to People, and did not delete Alice and 1 other record. Open it to check its records.",
        expect.any(Error),
        null,
        back.onError.mock.calls[0]![3],
        true,
        expect.any(Function),
      ),
    );
    expect(
      queue
        .attention()
        .filter((item) => item.kind === "deletion")
        .map((item) => item.name),
    ).toEqual(["Alice", "record 2"]);
    queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    expect(
      queue
        .attention()
        .filter((item) => item.kind === "deletion")
        .map((item) => item.name),
    ).toEqual(["record 2"]);
  });

  it("keeps a deletion the rules stopped allowing before it was sent, and nothing of one sent before them, which may have happened", () => {
    const rules = host(),
      { queue, page } = open(rules);
    const sent = queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    const unsent = queue.enqueue({
      kind: "delete",
      record: row(2, 4),
      name: "Bea",
      operationId: "delete",
      label: "Deleted the record",
    });
    page.sync({
      ...rules,
      revision: 2,
      revisionSha256: "b".repeat(64),
      operations: operations.filter((candidate) => candidate.kind !== "delete"),
    });
    queue.rulesChanged();
    expect([queue.find(sent), queue.find(unsent)]).toEqual([undefined, undefined]);
    expect(queue.attention()).toEqual([
      {
        kind: "deletion",
        id: unsent,
        recordId: 2,
        name: "Bea",
        reason: "The Collection's rules no longer allow this change, so dohc did not save it.",
      },
    ]);
  });

  it("keeps nothing of a deletion dohc could not confirm once the person discards it, since it may have happened", async () => {
    const rules = host(),
      { queue } = open(rules);
    const lost = queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    rules.calls[0]!.answer.reject(new Error("Lost reply"));
    await vi.waitFor(() => expect(queue.find(lost)?.state).toBe("unconfirmed"));
    queue.discard(lost);
    expect(queue.attention()).toEqual([]);
  });

  it("keeps nothing of a deletion whose record is already gone", async () => {
    const rules = host(),
      { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      label: "Deleted the record",
    });
    rules.calls[0]!.answer.resolve({ result: null });
    await vi.waitFor(() => expect(rules.read).toHaveBeenCalled());
    page.readShown(page.readStarted(), []);
    rules.calls[1]!.answer.resolve({ result: { rows: [], nextCursor: null } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(queue.attention()).toEqual([]);
  });
});

describe("a Collection whose folder moved while its page was closed", () => {
  it("tells the person that the change sent through the closed page failed, and sends it through a page opened at the new folder", async () => {
    const rules = host(),
      { queue, close } = open(rules);
    const moved = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    close();
    rules.calls[0]!.answer.reject(
      new Error(
        "Error invoking remote method 'desktop:dataset': Error: Collection reference broken: budget/dataset.json. Choose its current dataset.json path.",
      ),
    );
    await vi.waitFor(() => expect(shell.onError).toHaveBeenCalledOnce());
    expect(shell.onError.mock.calls[0]).toEqual([
      "dohc could not confirm the change to People. Open it to check its records.",
      expect.objectContaining({
        message: expect.stringContaining("Collection reference broken: budget/dataset.json."),
      }),
      expect.any(Function),
      expect.any(String),
    ]);
    expect(queue.find(moved)?.state).toBe("unconfirmed");
    const reopened = host();
    open(reopened);
    queue.retry(moved);
    expect(reopened.calls[0]!.request).toEqual(rules.calls[0]!.request);
    expect(rules.calls).toHaveLength(1);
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
    risk!.discard!();
    expect(queue.atRisk()).toEqual([]);
    expect(state(page, 1, name)).toBeUndefined();
    expect(rules.calls).toHaveLength(1);
  });

  it("lists a refused new record and a kept value, and leaves out a deletion that did not happen", async () => {
    const rules = host(),
      { queue } = open(rules);
    queue.enqueue({
      kind: "create",
      record: null,
      operationId: "create",
      values: { name: { value: "Bob", under: name } },
      label: "Created a record",
    });
    rules.calls[0]!.answer.reject(refusal("Name is taken."));
    await vi.waitFor(() => expect(queue.attention()).toHaveLength(1));
    queue.hold(row(2, 1), amount, "x", "Enter a number.");
    queue.enqueue({
      kind: "delete",
      record: row(3, 1),
      name: "Ada",
      operationId: "delete",
      label: "Deleted",
    });
    rules.calls[1]!.answer.reject(refusal("No."));
    await vi.waitFor(() => expect(queue.attention()).toHaveLength(3));
    expect(queue.atRisk().map(({ label, settling }) => ({ label, settling }))).toEqual([
      { label: "Amount of record 2 in People", settling: false },
      { label: "New record in People", settling: false },
    ]);
    for (const risk of queue.atRisk()) risk.discard!();
    expect(queue.atRisk()).toEqual([]);
    expect(queue.attention()).toMatchObject([{ kind: "deletion", name: "Ada" }]);
  });

  it("names each change's record as the page named it, also once the Collection refuses the change", async () => {
    const rules = host(),
      { queue } = open(rules);
    queue.enqueue({ ...edit(row(1, 2), name, "Alicia"), name: '"Alice"' });
    rules.calls[0]!.answer.reject(refusal("No."));
    await vi.waitFor(() => expect(queue.attention()).toHaveLength(1));
    queue.hold(row(2, 1), amount, "x", "Enter a number.", '"Bea"');
    expect(queue.atRisk().map(({ label }) => label)).toEqual([
      'Name of "Alice" in People',
      'Amount of "Bea" in People',
    ]);
    expect(queue.attention()).toMatchObject([
      { kind: "held", name: '"Alice"' },
      { kind: "held", name: '"Bea"' },
    ]);
  });

  it("gives a change in a table's queue made again a key of its own", () => {
    const first = open(host());
    const id = first.queue.enqueue(edit(row(1, 2), name, "Alicia"));
    const [before] = first.queue.atRisk();
    resetWriteQueuesForTests();
    shell = openShell();
    const again = open(host());
    expect(again.queue.enqueue(edit(row(1, 2), name, "Alicia"))).toBe(id);
    expect(again.queue.atRisk()[0]!.key).not.toBe(before!.key);
  });

  it("says waiting cannot save a change while its workspace is not open", () => {
    const { queue } = open({ ...host(), workspaceId: "elsewhere" });
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    expect(queue.atRisk()).toMatchObject([{ settling: false }]);
  });
});
