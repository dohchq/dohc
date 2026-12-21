import { describe, expect, it, vi } from "vitest";
import type { CollectionQueryResult, CollectionRecordGroup } from "@dohc/workspace-contracts";
import { createCollectionStore, type CollectionQueryInput } from "./store";
import { deferred, indexedValue, makeQueryResult, makeRecord } from "./testSupport";

const CURSOR = {
  sortValues: [{ present: true, value: "a" }],
  recordPath: "tasks/rec-1.md",
  recordId: "rec-1",
};

describe("createCollectionStore", () => {
  it("refresh runs the query and stores the result", async () => {
    const record = makeRecord("rec-1", [indexedValue("title", "First")]);
    const executor = vi.fn().mockResolvedValue(makeQueryResult([record]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });

    expect(store.getState().status).toBe("idle");
    await store.refresh();

    expect(executor).toHaveBeenCalledWith({ collectionPath: "tasks" });
    const state = store.getState();
    expect(state.status).toBe("ready");
    expect(state.records).toEqual([record]);
    expect(state.collection?.path).toBe("tasks");
    expect(state.error).toBeNull();
  });

  it("drops a stale response that resolves after a newer one", async () => {
    const stale = deferred<CollectionQueryResult>();
    const fresh = deferred<CollectionQueryResult>();
    const executor = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    const store = createCollectionStore({ collectionPath: "tasks", executor });

    const first = store.refresh();
    const second = store.refresh();
    fresh.resolve(makeQueryResult([makeRecord("rec-new")]));
    await second;
    stale.resolve(makeQueryResult([makeRecord("rec-old")]));
    await first;

    expect(store.getState().records.map((record) => record.id)).toEqual(["rec-new"]);
  });

  it("surfaces a query failure and recovers on the next refresh", async () => {
    const executor = vi
      .fn()
      .mockRejectedValueOnce(new Error("engine unavailable"))
      .mockResolvedValueOnce(makeQueryResult([makeRecord("rec-1")]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });

    await store.refresh();
    expect(store.getState().status).toBe("error");
    expect(store.getState().error).toBe("engine unavailable");

    await store.refresh();
    expect(store.getState().status).toBe("ready");
    expect(store.getState().error).toBeNull();
  });

  it("loadMore passes the cursor and appends the next page", async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([makeRecord("rec-1")], { nextCursor: CURSOR }))
      .mockResolvedValueOnce(makeQueryResult([makeRecord("rec-2")]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });

    await store.refresh();
    const paging = store.loadMore();
    // Hosts keep the loaded table rendered during pagination; the next
    // page must not flip the store back to loading.
    expect(store.getState().status).toBe("ready");
    await paging;

    expect(executor).toHaveBeenLastCalledWith({ collectionPath: "tasks", cursor: CURSOR });
    expect(store.getState().records.map((record) => record.id)).toEqual(["rec-1", "rec-2"]);
    expect(store.getState().nextCursor).toBeNull();

    await store.loadMore();
    expect(executor).toHaveBeenCalledTimes(2);
  });

  it("ignores a loadMore issued while one is already in flight", async () => {
    const page = deferred<CollectionQueryResult>();
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([makeRecord("rec-1")], { nextCursor: CURSOR }))
      .mockReturnValueOnce(page.promise);
    const store = createCollectionStore({ collectionPath: "tasks", executor });

    await store.refresh();
    const first = store.loadMore();
    const overlapping = store.loadMore();
    page.resolve(makeQueryResult([makeRecord("rec-2")]));
    await Promise.all([first, overlapping]);

    expect(executor).toHaveBeenCalledTimes(2);
    expect(store.getState().records.map((record) => record.id)).toEqual(["rec-1", "rec-2"]);
  });

  it("stores grouped results and merges groups across pages", async () => {
    const pageOneGroups: CollectionRecordGroup[] = [
      { value: "todo", records: [makeRecord("rec-1")] },
    ];
    const pageTwoGroups: CollectionRecordGroup[] = [
      { value: "todo", records: [makeRecord("rec-2")] },
      { value: "shipped", records: [makeRecord("rec-3")] },
    ];
    const executor = vi
      .fn()
      .mockResolvedValueOnce(
        makeQueryResult([makeRecord("rec-1")], { groups: pageOneGroups, nextCursor: CURSOR }),
      )
      .mockResolvedValueOnce(
        makeQueryResult([makeRecord("rec-2"), makeRecord("rec-3")], { groups: pageTwoGroups }),
      );
    const store = createCollectionStore({ collectionPath: "tasks", executor });

    await store.setQuery({ groupBy: "status" });
    await store.loadMore();

    const groups = store.getState().groups;
    expect(groups?.map((group) => group.value)).toEqual(["todo", "shipped"]);
    expect(groups?.[0]?.records.map((record) => record.id)).toEqual(["rec-1", "rec-2"]);
  });
});

describe("record invalidation", () => {
  const a = makeRecord("a");
  const b = makeRecord("b", [indexedValue("done", false)]);
  const c = makeRecord("c");
  const edited = makeRecord("b", [indexedValue("done", true)]);
  const afterA = { sortValues: [], recordPath: a.path, recordId: a.id };

  it("reads just the changed record and keeps the loaded boundary for the next page", async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([a, b, c], { nextCursor: CURSOR }))
      .mockResolvedValueOnce(makeQueryResult([edited], { nextCursor: afterA }))
      .mockResolvedValueOnce(makeQueryResult([makeRecord("d")]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.setQuery({ resolveRelations: true });
    const before = store.getState().records;
    await store.refresh([b.path]);
    expect(executor).toHaveBeenCalledTimes(2);
    expect(executor).toHaveBeenLastCalledWith({
      collectionPath: "tasks",
      resolveRelations: true,
      cursor: afterA,
      limit: 1,
    });
    const { records } = store.getState();
    expect(records).toEqual([a, edited, c]);
    expect(records[0]).toBe(a);
    expect(records[2]).toBe(c);
    expect(before[1]).toBe(b);
    await store.loadMore();
    expect(executor).toHaveBeenLastCalledWith({
      collectionPath: "tasks",
      resolveRelations: true,
      cursor: CURSOR,
    });
    expect(store.getState().records.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("restores all loaded pages when the requested record disappeared or moved", async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([a, b, c]))
      .mockResolvedValueOnce(makeQueryResult([c]))
      .mockResolvedValueOnce(makeQueryResult(structuredClone([a, c])));
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.refresh();
    await store.refresh([b.path]);
    expect(executor).toHaveBeenLastCalledWith({ collectionPath: "tasks" });
    expect(store.getState().records).toEqual([a, c]);
    expect(store.getState().records[1]).toBe(c);
  });

  it.each<[string, CollectionQueryInput, string, (typeof a)[], (typeof a)[]]>([
    ["an addition", {}, "tasks/d.md", [a, b, c], [a, b, c, makeRecord("d")]],
    ["a schema change", {}, "tasks/collection.yaml", [a, b, c], [a, edited, c]],
    [
      "leaving a filter",
      { filter: { field: "done", operator: "equals", value: false } },
      b.path,
      [b],
      [],
    ],
    [
      "entering a filter",
      { filter: { field: "done", operator: "equals", value: true } },
      b.path,
      [],
      [edited],
    ],
    ["a search", { search: "b" }, b.path, [b], []],
    ["a sort", { sort: [{ field: "done", direction: "asc" }] }, b.path, [a, b, c], [a, c, edited]],
  ])("repaginates for %s", async (_why, query, path, before, after) => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([...before]))
      .mockResolvedValueOnce(makeQueryResult([...after]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.setQuery(query);
    await store.refresh([path]);
    expect(executor).toHaveBeenLastCalledWith({ collectionPath: "tasks", ...query });
    expect(store.getState().records).toEqual(after);
  });

  it("moves a record to its new group while retaining unchanged records", async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(
        makeQueryResult([a, b], { groups: [{ value: false, records: [a, b] }] }),
      )
      .mockResolvedValueOnce(
        makeQueryResult([{ ...a }, edited], {
          groups: [
            { value: false, records: [{ ...a }] },
            { value: true, records: [edited] },
          ],
        }),
      );
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.setQuery({ groupBy: "done" });
    await store.refresh([b.path]);
    expect(executor).toHaveBeenLastCalledWith({ collectionPath: "tasks", groupBy: "done" });
    expect(store.getState().groups?.map((g) => g.records)).toEqual([[a], [edited]]);
    expect(store.getState().groups?.[0]?.records[0]).toBe(a);
  });

  it("does not splice a renamed row or keep a stale tail cursor", async () => {
    const moved = { ...b, path: "tasks/bb.md" };
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([a, b]))
      .mockResolvedValueOnce(makeQueryResult([moved]))
      .mockResolvedValueOnce(makeQueryResult([a, moved]))
      .mockResolvedValueOnce(makeQueryResult([moved], { nextCursor: CURSOR }))
      .mockResolvedValueOnce(makeQueryResult([a, moved, c]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.refresh();
    await store.refresh([b.path]);
    expect(store.getState().records).toEqual([a, moved]);
    await store.refresh([moved.path]);
    expect(store.getState().records).toEqual([a, moved, c]);
    expect(store.getState().nextCursor).toBeNull();
  });

  it("keeps the edit when paging races a refresh in either order", async () => {
    const page = deferred<CollectionQueryResult>();
    const edit = deferred<CollectionQueryResult>();
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([a, b], { nextCursor: CURSOR }))
      .mockReturnValueOnce(page.promise)
      .mockResolvedValueOnce(makeQueryResult([a, edited], { nextCursor: CURSOR }))
      .mockReturnValueOnce(edit.promise);
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.refresh();
    const stale = store.loadMore();
    await store.refresh([b.path]);
    expect(executor).toHaveBeenLastCalledWith({ collectionPath: "tasks" });
    page.resolve(makeQueryResult([c]));
    await stale;
    expect(store.getState().records).toEqual([a, edited]);
    const refresh = store.refresh([b.path]);
    await store.loadMore();
    edit.resolve(makeQueryResult([b], { nextCursor: CURSOR }));
    await refresh;
    expect(executor).toHaveBeenCalledTimes(4);
    expect(store.getState().records).toEqual([a, b]);
  });

  it("covers both changes when an edit overtakes another read and ignores its stale result", async () => {
    const stale = deferred<CollectionQueryResult>();
    const changedA = { ...a, conflicted: true };
    const executor = vi
      .fn()
      .mockResolvedValueOnce(makeQueryResult([a, b, c]))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(makeQueryResult([changedA, edited, c]));
    const store = createCollectionStore({ collectionPath: "tasks", executor });
    await store.refresh();
    const first = store.refresh([a.path]);
    await store.refresh([b.path]);
    stale.resolve(makeQueryResult([]));
    await first;
    expect(executor).toHaveBeenCalledTimes(3);
    expect(executor).toHaveBeenLastCalledWith({ collectionPath: "tasks" });
    expect(store.getState().records).toEqual([changedA, edited, c]);
  });
});
