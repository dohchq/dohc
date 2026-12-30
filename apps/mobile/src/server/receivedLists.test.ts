import { describe, it, expect, vi } from "vitest";
import { collectionWords as fields } from "@dohc/interface-words/collections";
import { receivedDeletion } from "../collections/receivedDeletion";
import { createServerClient } from "./client";
import { savedCreate, readDeleteAnswer, readDescription } from "./phoneCollections";
import {
  canSendDelete,
  listWriteProblem,
  readLists,
  writeList,
  type ListCursor,
} from "./receivedLists";
import { deferred, testServer, type Answer } from "./testServer";

const path = "/sync/account/received-canvases/share-1/lists";
const list = { datasetId: "fair", name: "Print fair" };
const table = {
  tableId: "day",
  name: "Market day",
  fields: [{ fieldId: "name", name: "Name", type: "text", editable: false, reversible: false }],
  primaryFieldId: "name",
  createFields: [],
  canRead: true,
  canCreate: false,
  canDelete: false,
};
const description = { ...list, revision: 1, revisionSha256: "a".repeat(64), tables: [table] };
const ok = (result: object) => ({ status: 200, body: { ok: true, result } });
function setup() {
  const server = testServer();
  const signal = new AbortController().signal;
  const onSignedOut = vi.fn();
  const client = createServerClient({ ...server, token: "phone", signal, onSignedOut });
  return {
    server,
    client,
    onSignedOut,
    load: (cursor: ListCursor = null) =>
      readLists(client, "share-1", "fair", undefined, cursor, signal),
    lists: (cursor: ListCursor = null) =>
      readLists(client, "share-1", undefined, undefined, cursor, signal),
  };
}

describe("lists for a specific phone invitation", () => {
  const history = "c".repeat(64);
  const writeRevision = "b".repeat(64);
  const permitted = {
    ...description,
    history,
    writeRevision,
    supportsDeleteHistory: true,
    tables: [{ ...table, canDelete: true }],
  };
  const record = { id: "paper", version: 4, values: { name: "Paper" } };
  const page = {
    status: "ready",
    history,
    rows: [record],
    files: {},
    relations: {},
    nextCursor: null,
  };
  const deletion = {
    operation: "collectionDelete",
    writeRevision,
    args: {
      datasetId: list.datasetId,
      tableId: table.tableId,
      history,
      revision: 1,
      revisionSha256: description.revisionSha256,
      recordId: record.id,
      expectedVersion: record.version,
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
    },
  } as const;
  async function opened() {
    const { server, client, onSignedOut, load } = setup();
    const current = vi.fn(() => true);
    const shown = vi.fn(() => true);
    const reload = vi.fn();
    const state = receivedDeletion(
      {
        client,
        origin: server.origin,
        userId: "ana",
        email: "ana@example.test",
        isCurrent: current,
        accountName: async () => "Ana",
      },
      "share-1",
    );
    server.on("POST", path, ok(permitted), ok(page));
    const records = await load();
    if (records.kind !== "records") throw Error("missing table");
    state.loaded(records);
    const ask = (confirm = async () => true) =>
      state.ask(records, record, deletion.args.idempotencyKey, confirm, shown, reload);
    const writes = () => server.calls.slice(2).map((call) => call.body);
    return { state, server, ask, writes, current, shown, reload, records, onSignedOut };
  }
  it.each(["new page", "refreshing", "old sign-in", "hidden"])(
    "ignores an earlier confirmation after %s",
    async (cause) => {
      const { state, ask, writes, records, current, shown } = await opened();
      const answer = deferred<boolean>();
      const asking = ask(() => answer.promise);
      if (cause === "old sign-in") current.mockReturnValue(false);
      else if (cause === "hidden") shown.mockReturnValue(false);
      else {
        state.reading();
        if (cause === "new page") state.loaded({ ...records });
      }
      answer.resolve(true);
      await asking;
      expect(writes()).toEqual([]);
    },
  );
  it.each([{ status: 404 }, "offline" as const, ok({ saved: {}, rulesChanged: true })])(
    "requires a fresh authorized page before an exact manual retry after %j",
    async (failure) => {
      const { state, server, ask, writes, shown, reload, records, onSignedOut } = await opened();
      server.on("POST", path, failure, ok({ saved: {} }));
      await ask();
      expect(onSignedOut).not.toHaveBeenCalled();
      const lost = state.snapshot()!;
      expect(lost.notice).toBe(fields.notConfirmed);
      await state.retry(records, lost, shown, reload);
      const fresh = {
        ...records,
        page: { ...page, status: "ready" as const, rows: [], next: null },
      };
      state.loaded(fresh);
      await state.retry(records, lost, shown, reload);
      expect(writes()).toEqual([deletion]);
      await Promise.all([
        state.retry(fresh, lost, shown, reload),
        state.retry(fresh, lost, shown, reload),
      ]);
      expect(writes()).toEqual([deletion, deletion]);
      expect(state.snapshot()).toBeNull();
      expect(reload).toHaveBeenCalledTimes(2);
    },
  );
  it.each(["history", "grant", "version", "access"])(
    "retires a retry permanently after changed %s",
    async (cause) => {
      const { state, server, ask, writes, shown, reload, records } = await opened();
      server.on("POST", path, { status: 404 });
      await ask();
      const lost = state.snapshot()!;
      if (cause === "access") state.retire();
      else if (cause === "version")
        state.loaded({
          ...records,
          page: {
            ...page,
            status: "ready" as const,
            next: null,
            rows: [{ ...record, version: 5 }],
          },
        });
      else state.describe("new", cause === "history" ? "e".repeat(64) : history);
      state.loaded(records);
      await state.retry(records, lost, shown, reload);
      expect(writes()).toEqual([deletion]);
      expect(state.snapshot()?.notice).toContain(fields.notConfirmed);
      expect(state.snapshot()?.retry).toBeUndefined();
      if (cause === "history") expect(state.snapshot()?.notice).toContain(fields.historyChanged);
    },
  );
  it("does not use a late success to reload the replacement list", async () => {
    const { state, server, ask, writes, reload } = await opened();
    const answer = deferred<Answer>();
    server.on("POST", path, () => answer.promise);
    const sending = ask();
    await vi.waitFor(() => expect(writes()).toEqual([deletion]));
    state.reading();
    state.describe("replacement", "e".repeat(64));
    answer.resolve(ok({ saved: {} }));
    await sending;
    expect(reload).not.toHaveBeenCalled();
    expect(state.snapshot()?.notice).toContain(fields.historyChanged);
    expect(state.snapshot()?.retry).toBeUndefined();
  });
  it("never treats a later refusal as proof an uncertain delete failed", async () => {
    const { state, server, ask, writes, records, shown, reload } = await opened();
    server.on(
      "POST",
      path,
      "offline",
      ok({ refused: { code: "disallowed", message: "Did not save" } }),
    );
    await ask();
    state.loaded(records);
    await state.retry(records, state.snapshot()!, shown, reload);
    expect(writes()).toEqual([deletion, deletion]);
    expect(state.snapshot()).toEqual({ notice: fields.notConfirmed });
  });
  it.each(["history", "writeRevision", "supportsDeleteHistory"] as const)(
    "drops an older cursor before reading a page with different %s",
    async (key) => {
      const { server, client, load } = setup();
      const next = {
        ...permitted,
        [key]: key === "supportsDeleteHistory" ? false : "f".repeat(64),
      };
      let observed = false;
      server.on("POST", path, ok(permitted), ok(page), ok(next), (call) => {
        expect(observed).toBe(true);
        expect(call.body).toEqual({
          operation: "collectionRecords",
          args: { datasetId: "fair", tableId: "day" },
        });
        return ok({ ...page, history: next.history });
      });
      const original = await load();
      if (original.kind !== "records") throw Error("missing table");
      const result = await readLists(
        client,
        "share-1",
        "fair",
        undefined,
        { id: "2", value: "Acme" },
        new AbortController().signal,
        {
          scope: original.scope,
          describe(scope) {
            observed = scope !== original.scope;
          },
          changed: vi.fn(),
        },
      );
      expect(result.kind === "records" && canSendDelete(result, deletion, true)).toBe(false);
    },
  );
  it("rejects a crossed page before it can authorize a delete", async () => {
    const { server, client } = setup();
    const changed = vi.fn();
    server.on("POST", path, ok(permitted), ok({ ...page, history: "e".repeat(64) }));
    await expect(
      readLists(client, "share-1", "fair", undefined, null, new AbortController().signal, {
        scope: null,
        describe: vi.fn(),
        changed,
      }),
    ).rejects.toMatchObject({ problem: "invalid" });
    expect(changed).toHaveBeenCalledOnce();
  });
  it("allows a missing row only on explicit retry and never a different version", async () => {
    const { server, load } = setup();
    for (const [rows, first, retry] of [
      [[record], true, true],
      [[], false, true],
      [[{ ...record, version: 5 }], false, false],
    ] as const) {
      server.on("POST", path, ok(permitted), ok({ ...page, rows }));
      const result = await load();
      if (result.kind !== "records") throw Error("missing table");
      expect(canSendDelete(result, deletion, false)).toBe(first);
      expect(canSendDelete(result, deletion, true)).toBe(retry);
    }
  });
  it("requires explicit delete support and a valid history, independently of table permission", () => {
    const history = "c".repeat(64);
    for (const supportsDeleteHistory of [undefined, false, "true", 1, true]) {
      const parsed = readDescription(
        { ...description, history, supportsDeleteHistory },
        list.datasetId,
      );
      expect(parsed?.supportsDeleteHistory).toBe(supportsDeleteHistory === true);
      expect(parsed?.tables[0]?.canDelete).toBe(false);
    }
    expect(
      readDescription({ ...description, supportsDeleteHistory: true }, list.datasetId)
        ?.supportsDeleteHistory,
    ).toBe(false);
    expect(
      readDescription({ ...description, history: history.toUpperCase() }, list.datasetId),
    ).toBeNull();
  });
  it("accepts only unambiguous answers to a deletion", () => {
    expect(readDeleteAnswer({ historyChanged: true })).toEqual({ kind: "historyChanged" });
    expect(readDeleteAnswer({ saved: {} })).toEqual({ kind: "saved" });
    for (const answer of [
      { saved: {}, historyChanged: true },
      { saved: [] },
      { saved: { version: 1 } },
      { rulesChanged: true, saved: {} },
      { refused: { code: "", message: "No" } },
    ])
      expect(readDeleteAnswer(answer)).toBeNull();
  });
  it("bounds the entire receipt check including a stalled body after slow headers", async () => {
    vi.useFakeTimers();
    try {
      const client = createServerClient({
        ...testServer(),
        token: "phone",
        signal: new AbortController().signal,
        fetch: async (_, init) => {
          await new Promise((resolve) => setTimeout(resolve, 4900));
          return new Response(
            new ReadableStream({
              start(controller) {
                init.signal!.addEventListener("abort", () =>
                  controller.error(new Error("aborted")),
                );
              },
            }),
          );
        },
      });
      const result = vi.fn();
      const check = savedCreate(
        client,
        { listsPath: path },
        {
          datasetId: list.datasetId,
          tableId: table.tableId,
          idempotencyKey: crypto.randomUUID(),
          revision: 1,
          revisionSha256: description.revisionSha256,
          values: {},
        },
      ).then(result);
      await vi.advanceTimersByTimeAsync(4999);
      expect(result).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toHaveBeenCalledWith(null);
      await check;
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for a receipt without sending values or the old write revision", async () => {
    const { server, client } = setup();
    server.on("POST", path, ok({ saved: true }), { status: 404 }, { status: 503 });
    const args = {
      datasetId: list.datasetId,
      tableId: table.tableId,
      idempotencyKey: crypto.randomUUID(),
    };
    const ask = () =>
      savedCreate(
        client,
        { listsPath: path },
        {
          ...args,
          revision: 1,
          revisionSha256: description.revisionSha256,
          values: { name: "Paper" },
        },
      );
    expect(await ask()).toBe(true);
    expect(server.calls[0]?.body).toEqual({ operation: "collectionSaved", args });
    expect(await ask()).toBe(false);
    expect(await ask()).toBeNull();
  });
  it("keeps an oversized change editable before it becomes an uncertain save", () => {
    const change = (name: string) => ({
      writeRevision: "b".repeat(64),
      operation: "collectionCreate" as const,
      args: {
        datasetId: list.datasetId,
        tableId: table.tableId,
        revision: 1,
        revisionSha256: description.revisionSha256,
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        values: { name },
      },
    });
    const bytes = (name: string) => new TextEncoder().encode(JSON.stringify(change(name))).length;
    const limit = 128 * 1024;
    const fits = '🖨"\n' + "a".repeat(limit - bytes('🖨"\n'));
    expect(listWriteProblem(change(fits + "é"))).toContain(String(limit + 2));
    expect(listWriteProblem(change(fits + "é"))).toContain(String(limit));
    expect(listWriteProblem(change(fits))).toBeNull();
    expect(listWriteProblem(change("Ink"))).toBeNull();
  });
  it("resends only on request with the original revision, key and record version", async () => {
    const { server, client, onSignedOut } = setup();
    const writeRevision = "e".repeat(64);
    const args = {
      revision: description.revision,
      revisionSha256: description.revisionSha256,
      datasetId: list.datasetId,
      tableId: table.tableId,
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
    };
    const target = { ...args, recordId: "paper", expectedVersion: 4 };
    const edit = {
      operation: "collectionEdit",
      writeRevision,
      args: { ...target, fieldId: "name", value: "Blue paper" },
    } as const;
    server.on(
      "POST",
      path,
      { status: 404 },
      ok({ saved: { version: 5, priorValue: "White paper" } }),
      ok({ saved: { id: "ink", version: 1 } }),
      ok({ refused: { code: "stale_record", message: "Changed" } }),
      ok({ rulesChanged: true }),
      ok({ saved: {} }),
    );
    const save = () => writeList(client, "share-1", edit);
    await expect(save()).rejects.toMatchObject({ problem: "not-found" });
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(server.calls).toHaveLength(1);
    expect(await save()).toEqual({ kind: "saved", version: 5, priorValue: "White paper" });
    expect(server.calls.map((c) => c.body)).toEqual([edit, edit]);
    expect(
      await writeList(client, "share-1", {
        operation: "collectionCreate",
        writeRevision,
        args: { ...args, values: { name: "Ink" } },
      }),
    ).toEqual({ kind: "saved", id: "ink" });
    expect(
      await writeList(client, "share-1", {
        operation: "collectionDelete",
        writeRevision,
        args: { ...target, history: "c".repeat(64) },
      }),
    ).toMatchObject({ kind: "refused", code: "stale_record" });
    expect(await save()).toEqual({ kind: "rulesChanged" });
    await expect(save()).rejects.toMatchObject({ problem: "invalid" });
  });
  it("sends only the chosen share and page, and keeps only allowed fields", async () => {
    const { server, lists, load } = setup();
    const after = { id: "2", value: "Acme" };
    server.on(
      "POST",
      path,
      ok({ collections: [list], nextCursor: "fair" }),
      ok({ collections: [], nextCursor: null }),
      ok(description),
      ok({
        status: "ready",
        rows: [{ id: "3", version: 1, values: { name: "Paper", secret: "omit" } }],
        files: {},
        relations: {},
        nextCursor: null,
      }),
    );
    expect(await lists()).toMatchObject({ items: [list], next: "fair" });
    expect(await lists("fair")).toMatchObject({ items: [], next: null });
    const result = await load(after);
    expect(result).toMatchObject({ page: { rows: [{ values: { name: "Paper" } }] } });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(server.calls.map((call) => call.body)).toEqual([
      { operation: "collections", args: {} },
      { operation: "collections", args: { cursor: "fair" } },
      { operation: "collection", args: { datasetId: "fair" } },
      { operation: "collectionRecords", args: { datasetId: "fair", tableId: "day", after } },
    ]);
  });
  it("handles multiple tables, no read, an outage and revocation without signing out", async () => {
    const { server, load, onSignedOut } = setup();
    server.on(
      "POST",
      path,
      ok({ ...description, tables: [table, { ...table, tableId: "two" }] }),
      ok({ ...description, tables: [{ ...table, canRead: false }] }),
      "offline",
      { status: 404 },
    );
    expect((await load()).kind).toBe("tables");
    expect(await load()).toMatchObject({ kind: "records", page: null });
    await expect(load()).rejects.toMatchObject({ problem: "offline" });
    await expect(load()).rejects.toMatchObject({ problem: "not-found" });
    expect(onSignedOut).not.toHaveBeenCalled();
  });
});
