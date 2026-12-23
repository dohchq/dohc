import { describe, it, expect, vi } from "vitest";
import { createServerClient, requestGenerations } from "./client";
import { readLists, type ListCursor } from "./receivedLists";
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
    onSignedOut,
    load: (cursor: ListCursor = null, loading = signal) =>
      readLists(client, "share-1", "fair", undefined, cursor, loading),
    lists: (cursor: ListCursor = null) =>
      readLists(client, "share-1", undefined, undefined, cursor, signal),
  };
}
describe("lists for a specific phone invitation", () => {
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
