import { describe, it, expect, vi } from "vitest";
import { createServerClient, requestGenerations } from "./client";
import { listWriteProblem, readLists, writeList, type ListCursor } from "./receivedLists";
import { testServer, deferred, type Answer } from "./testServer";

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
    signal,
    onSignedOut,
    load: (cursor: ListCursor = null, loading = signal) =>
      readLists(client, "share-1", "fair", undefined, cursor, loading),
    lists: (cursor: ListCursor = null) =>
      readLists(client, "share-1", undefined, undefined, cursor, signal),
  };
}
describe("lists for a specific phone invitation", () => {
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
  it("keeps older relays read-only and checks the authority stamp before editing", async () => {
    const { server, load } = setup();
    const records = ok({ status: "ready", rows: [], files: {}, relations: {}, nextCursor: null });
    const writeRevision = "c".repeat(64);
    server.on(
      "POST",
      path,
      ok(description),
      records,
      ok({ ...description, writeRevision }),
      records,
      ok({ ...description, writeRevision: "bad" }),
    );
    const old = await load();
    expect(old.kind === "records" && old.description.writeRevision).toBeUndefined();
    expect(await load()).toMatchObject({ description: { writeRevision } });
    await expect(load()).rejects.toMatchObject({ problem: "invalid" });
  });
  it("resends only on request with the original revision, key and record version", async () => {
    const { server, client, signal, onSignedOut } = setup();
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
    const save = () => writeList(client, "share-1", edit, signal);
    await expect(save()).rejects.toMatchObject({ problem: "not-found" });
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(server.calls).toHaveLength(1);
    expect(await save()).toEqual({ kind: "saved", version: 5, priorValue: "White paper" });
    expect(server.calls.map((c) => c.body)).toEqual([edit, edit]);
    expect(
      await writeList(
        client,
        "share-1",
        {
          operation: "collectionCreate",
          writeRevision,
          args: { ...args, values: { name: "Ink" } },
        },
        signal,
      ),
    ).toEqual({ kind: "saved", id: "ink" });
    expect(
      await writeList(
        client,
        "share-1",
        { operation: "collectionDelete", writeRevision, args: target },
        signal,
      ),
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
  it("drops an interrupted page before it can start a record read", async () => {
    const { server, load } = setup();
    const wait = deferred<Answer>();
    server.on("POST", path, () => wait.promise);
    const reads = requestGenerations();
    const first = reads.nextAbortable();
    const held = load(null, first.signal);
    reads.abort();
    wait.resolve(ok(description));
    await expect(held).rejects.toMatchObject({ problem: "cancelled" });
    expect(server.calls).toHaveLength(1);
  });
});
