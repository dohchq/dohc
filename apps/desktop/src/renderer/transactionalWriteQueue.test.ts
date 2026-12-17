import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import { deferred, type Deferred } from "../testing/deferred";
import type { TransactionalField } from "./transactionalCollectionModel";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import {
  handleOfflineWriteSessionChange,
  hasWriteQueueForTests,
  NOT_CONFIRMED,
  resetWriteQueuesForTests,
  seedOfflineWriteSessionKey,
  tableChangesAtRisk,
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
    | "persistOfflineWrites"
    | "verifyOfflineReplay"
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
});

describe("a value dohc did not save", () => {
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
});

describe("owner offline write queue", () => {
  it("queues consecutive offline edits, chains expectedVersion on reconnect, and persists across restarts", async () => {
    const saved: unknown[][] = [];
    const rules = host({
      offline: true,
      allowOfflineQueue: true,
      offlineHost: "relay.test",
      persistOfflineWrites: (entries) => {
        saved.push(entries.map((entry) => ({ key: entry.key, values: entry.values })));
      },
    });
    const { queue, page } = open(rules);
    queue.hydrateOfflineWrites([]);

    queue.enqueue(edit(row(1, 7), name, "Alicia"));
    queue.enqueue(edit(row(1, 7), amount, 42));
    expect(rules.calls).toHaveLength(0);
    expect(queue.offlineQueuedCount()).toBe(2);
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
    expect(saved.at(-1)).toHaveLength(2);

    // Reconnect: sends in strict FIFO order and chains version 7 -> 8 -> 9.
    page.sync({ ...rules, offline: false });
    expect(rules.calls).toHaveLength(1);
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
    expect(saved.at(-1)).toEqual([]);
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

  it("holds a mid-request never-sent offline refusal without spinning and replays after reconnect", async () => {
    const rules = host({ offline: false, allowOfflineQueue: true, offlineHost: "relay.test" });
    const { queue, page } = open(rules);
    queue.enqueue(edit(row(1, 2), name, "Alicia"));
    const words =
      "dohc did not save this change. This Collection is read-only until relay.test is reachable.";
    rules.calls[0]!.answer.reject(
      Object.assign(new Error(words), {
        code: "operation_refused",
        refusal: { code: "offline", message: words },
      }),
    );
    await vi.waitFor(() => expect(queue.offlineQueuedCount()).toBe(1));
    expect(rules.calls).toHaveLength(1);
    expect(rules.describe).toHaveBeenCalledOnce();

    // Flip offline -> online triggers replay once.
    page.sync({ ...rules, offline: true });
    expect(rules.calls).toHaveLength(1);
    page.sync({ ...rules, offline: false });
    expect(rules.calls).toHaveLength(2);
    rules.calls[1]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
  });

  it("moves hydrated writes to held attention instead of replaying when hostEpochMismatch is true", () => {
    const saved: unknown[][] = [];
    const rules = host({
      offline: false,
      allowOfflineQueue: true,
      persistOfflineWrites: (entries) => {
        saved.push([...entries]);
      },
    });
    const { queue, page } = open(rules);
    queue.hydrateOfflineWrites(
      [
        {
          key: "55555555-5555-4555-8555-555555555555",
          kind: "edit",
          record: { id: 1, key: "1" },
          name: "Alice",
          operationId: "edit",
          values: { name: { value: "Alicia", under: name } },
          baseVersion: 2,
          label: "Saved the edit",
          undo: false,
        },
      ],
      { hostEpochMismatch: true },
    );
    expect(rules.calls).toHaveLength(0);
    expect(queue.size).toBe(0);
    expect(page.statuses.get("1", "name")).toMatchObject({
      state: "refused",
      value: "Alicia",
      reason:
        "The Collection's server copy was reset while you were offline. Check the records before saving again.",
    });
    expect(saved.at(-1)).toEqual([]);
  });

  it("discards an unsent offline write before reconnect and holds writes through sign-out", () => {
    const rules = host({ offline: true, allowOfflineQueue: true, offlineHost: "relay.test" });
    const { queue, page } = open(rules);
    const id = queue.enqueue(edit(row(1, 2), name, "Alicia"));
    page.sync({ ...rules, offline: true, signedOut: true });
    expect(queue.size).toBe(1);
    expect(page.statuses.get("1", "name")).toMatchObject({
      state: "waiting",
      reason: "Waiting for you to sign in to sync",
    });
    queue.discardQueued(id);
    expect(queue.size).toBe(0);
    expect(page.statuses.get("1", "name")).toBeUndefined();
  });

  it("keeps offline writes persisted while sending, skips persistence on ordinary online edits, and verifies hostEpoch before live reconnect replay", async () => {
    const saved: string[][] = [];
    const onlineRules = host({
      offline: false,
      allowOfflineQueue: true,
      persistOfflineWrites: (entries) => {
        saved.push(entries.map((entry) => entry.key));
      },
    });
    const { queue, page } = open(onlineRules);
    queue.hydrateOfflineWrites([]);

    // Ordinary online edit triggers zero offline persistence writes.
    queue.enqueue(edit(row(1, 2), name, "Online"));
    onlineRules.calls[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(saved).toHaveLength(0);

    // Go offline and enqueue a write; it persists immediately and stays persisted while sending on reconnect.
    let mismatch = false;
    const verifyOfflineReplay = vi.fn(async () => ({
      hostEpochMismatch: mismatch,
      serverOnline: true,
    }));
    page.sync({ ...onlineRules, offline: true, verifyOfflineReplay });
    queue.enqueue(edit(row(1, 3), name, "Offline1"));
    expect(saved.at(-1)).toHaveLength(1);

    page.sync({ ...onlineRules, offline: false, verifyOfflineReplay });
    await vi.waitFor(() => expect(onlineRules.calls).toHaveLength(2));
    // Still persisted while in flight (state === "sending")!
    expect(saved.at(-1)).toHaveLength(1);
    onlineRules.calls[1]!.answer.resolve({ result: { id: 1, version: 4 } });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(saved.at(-1)).toEqual([]);

    // Live reconnect with hostEpochMismatch refuses replay without sending to reset server.
    mismatch = true;
    page.sync({ ...onlineRules, offline: true, verifyOfflineReplay });
    queue.enqueue(edit(row(1, 4), name, "OfflineReset"));
    page.sync({ ...onlineRules, offline: false, verifyOfflineReplay });
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(onlineRules.calls).toHaveLength(2);
    expect(page.statuses.get("1", "name")).toMatchObject({
      state: "refused",
      value: "OfflineReset",
      reason:
        "The Collection's server copy was reset while you were offline. Check the records before saving again.",
    });
  });

  it("holds writes on updateFailed, persists signed-out partial discards, reports save errors, and clears on session switch", async () => {
    const saved: string[][] = [];
    let failSave = false;
    const rules = host({
      offline: true,
      allowOfflineQueue: true,
      offlineHost: "relay.test",
      persistOfflineWrites: async (entries) => {
        if (failSave) throw new Error("Disk full");
        saved.push(entries.map((entry) => entry.key));
      },
    });
    const { queue, page } = open(rules);
    queue.hydrateOfflineWrites([]);

    const first = queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      operationId: "delete",
      label: "Deleted the record",
    });
    queue.enqueue({
      kind: "delete",
      record: row(2, 4),
      operationId: "delete",
      label: "Deleted the record",
    });
    await vi.waitFor(() => expect(saved.at(-1)).toHaveLength(2));

    // updateFailed holds existing queued writes without dropping them.
    page.sync({ ...rules, offline: true, updateFailed: true });
    expect(queue.size).toBe(2);

    // Partial discard while signed out persists the remaining entry.
    page.sync({ ...rules, offline: true, signedOut: true, updateFailed: false });
    queue.discardQueued(first);
    await vi.waitFor(() => expect(saved.at(-1)).toHaveLength(1));

    // Save failure is reported via onError instead of swallowed.
    failSave = true;
    page.sync({ ...rules, offline: true, signedOut: false });
    queue.enqueue(edit(row(3, 1), name, "FailSave"));
    await vi.waitFor(() =>
      expect(rules.onError).toHaveBeenCalledWith(
        "Disk full",
        expect.any(Error),
        expect.any(Function),
        expect.any(String),
      ),
    );
    // Unpersisted delete/edit stays atRisk.
    expect(queue.atRisk().length).toBeGreaterThan(0);

    // Signing out preserves unpersisted writes in memory and in tableChangesAtRisk; same-account sign-in after startup seed keeps them, while switching to another account clears them.
    seedOfflineWriteSessionKey("account-a");
    page.sync({ ...rules, offline: true, signedOut: false });
    queue.hydrateOfflineWrites([]);
    queue.enqueue(edit(row(3, 1), name, "KeepAcrossSignOut"));
    await vi.waitFor(() => expect(queue.atRisk().length).toBeGreaterThan(0));
    handleOfflineWriteSessionChange(null);
    expect(queue.size).toBe(3);
    expect(tableChangesAtRisk().length).toBeGreaterThan(0);

    // Same account signs back in: unpersisted write is still preserved!
    handleOfflineWriteSessionChange("account-a");
    expect(queue.size).toBe(3);

    handleOfflineWriteSessionChange("account-b");
    expect(queue.size).toBe(0);
    expect(tableChangesAtRisk()).toEqual([]);

    // Mid-request offline refusal transitions ALL later unsent writes together (calling queuedOffline and persisting them).
    const persistedBoth: string[][] = [];
    const queuedOffline = vi.fn();
    const multiRules = {
      ...host({
        offline: false,
        allowOfflineQueue: true,
        persistOfflineWrites: (entries) => {
          persistedBoth.push(entries.map((entry) => entry.key));
        },
      }),
      queuedOffline,
    };
    const multiQueue = writeQueueFor("multi-scope");
    const multiPage = multiQueue.page();
    multiPage.sync(multiRules);
    multiPage.open();
    multiQueue.hydrateOfflineWrites([]);
    const editId = multiQueue.enqueue(edit(row(1, 2), name, "MoveFirst"));
    const createId = multiQueue.enqueue({
      kind: "create",
      record: null,
      operationId: "create",
      values: { name: { value: "QueuedBehind", under: name } },
      label: "Created a record",
    });
    const offlineErr = Object.assign(new Error("Offline"), {
      code: "operation_refused",
      refusal: { code: "offline", message: "Offline" },
    });
    multiRules.calls[0]!.answer.reject(offlineErr);
    await vi.waitFor(() => expect(queuedOffline).toHaveBeenCalledTimes(2));
    expect(queuedOffline.mock.calls.map(([w]) => w.id)).toEqual([editId, createId]);
    expect(persistedBoth.at(-1)).toHaveLength(2);

    // Closing the page during the final discard keeps the queue in tableChangesAtRisk until persistence settles.
    const flush = deferred<void>();
    failSave = false;
    const flushRules = host({
      offline: true,
      allowOfflineQueue: true,
      persistOfflineWrites: (entries) => (entries.length === 0 ? flush.promise : undefined),
    });
    const flushQueue = writeQueueFor("flush-scope");
    const flushPage = flushQueue.page();
    flushPage.sync(flushRules);
    const closeFlush = flushPage.open();
    flushQueue.hydrateOfflineWrites([]);
    const writeId = flushQueue.enqueue(edit(row(1, 2), name, "DiscardMe"));
    flushQueue.discardQueued(writeId);
    closeFlush();
    expect(hasWriteQueueForTests("flush-scope")).toBe(true);
    expect(tableChangesAtRisk().some((risk) => risk.settling)).toBe(true);
    flush.resolve();
    await vi.waitFor(() => expect(hasWriteQueueForTests("flush-scope")).toBe(false));
    expect(tableChangesAtRisk()).toEqual([]);
  });

  it("retains failed removal persistence until retried and does not resurrect discarded writes", async () => {
    let failRemoval = false;
    const saved: Array<readonly { key: string }[]> = [];
    const rules = host({
      offline: true,
      allowOfflineQueue: true,
      persistOfflineWrites: async (entries) => {
        if (entries.length === 0 && failRemoval) throw new Error("Disk read-only");
        saved.push(entries);
      },
    });
    const queue = writeQueueFor("failed-removal-scope");
    const page = queue.page();
    page.sync(rules);
    const close = page.open();
    queue.hydrateOfflineWrites([]);

    const delId = queue.enqueue({
      kind: "delete",
      record: row(1, 2),
      name: "Alice",
      operationId: "delete",
      values: {},
      label: "Deleted Alice",
    });
    await vi.waitFor(() => expect(saved.at(-1)).toHaveLength(1));
    const persistedEntry = saved.at(-1)![0]!;

    failRemoval = true;
    queue.discardQueued(delId);
    close();

    await vi.waitFor(() =>
      expect(shell.onError).toHaveBeenCalledWith(
        "Disk read-only",
        expect.any(Error),
        expect.any(Function),
        expect.any(String),
      ),
    );
    // Queue is retained (not pruned) and tableChangesAtRisk warns so closing won't silently resurrect the discarded deletion.
    expect(hasWriteQueueForTests("failed-removal-scope")).toBe(true);
    expect(tableChangesAtRisk().some((risk) => !risk.settling)).toBe(true);

    // Even if hydration reads the stale disk file before retry succeeds, the discarded key stays retired.
    queue.hydrateOfflineWrites([persistedEntry as never]);
    expect(queue.size).toBe(0);

    // Retrying once storage recovers clears the disk queue, settles the notice, clears close risk, and prunes the queue.
    failRemoval = false;
    const retry = (shell.onError.mock.calls.at(-1) as unknown[])[2] as () => void;
    retry();
    await vi.waitFor(() => expect(hasWriteQueueForTests("failed-removal-scope")).toBe(false));
    expect(saved.at(-1)).toEqual([]);
    expect(tableChangesAtRisk()).toEqual([]);
  });

  it("preserves sent requests and uncertainty across restarts and marks migrated creates uncertain instead of rebuilding", async () => {
    const snapshots: Array<
      readonly import("../ipc/offlineCollectionWritesContract").PersistedOfflineWrite[]
    > = [];
    const rulesV1 = host({
      offline: true,
      allowOfflineQueue: true,
      revision: 1,
      revisionSha256: "sha-v1",
      persistOfflineWrites: (entries) => {
        snapshots.push(entries);
      },
      verifyOfflineReplay: async () => ({ hostEpochMismatch: false, serverOnline: true }),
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

    // Unconfirmed write is still reported atRisk even though persisted, and disk snapshot carries sentRequest + uncertain.
    expect(queue1.atRisk().length).toBeGreaterThan(0);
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
      persistOfflineWrites: () => {},
      verifyOfflineReplay: async () => ({ hostEpochMismatch: false, serverOnline: true }),
    });
    const queue2 = writeQueueFor("uncertain-create-same");
    const page2 = queue2.page();
    page2.sync(rulesSame);
    page2.open();
    queue2.hydrateOfflineWrites(persisted);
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
      persistOfflineWrites: () => {},
      verifyOfflineReplay: async () => ({ hostEpochMismatch: false, serverOnline: true }),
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
