import { describe, expect, it, vi } from "vitest";
import type { CollectionQueryResult, CollectionRecordGroup } from "@dohc/workspace-contracts";
import { createCollectionStore, type CollectionQueryInput } from "./store";
import { indexedValue, makeQueryResult, makeRecord } from "./testSupport";

const CURSOR = {
  sortValues: [{ present: true, value: "a" }],
  recordPath: "tasks/rec-1.md",
  recordId: "rec-1",
};

describe("createCollectionStore", () => {
  it("drops a stale response that resolves after a newer one", async () => {
    const stale = Promise.withResolvers<CollectionQueryResult>();
    const fresh = Promise.withResolvers<CollectionQueryResult>();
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

  it("stores grouped results and merges groups across pages", async () => {
    const number = 9007199254740993n;
    const text = "bigint:9007199254740993";
    const pageOneGroups: CollectionRecordGroup[] = [
      { value: number, records: [makeRecord("rec-1")] },
    ];
    const pageTwoGroups: CollectionRecordGroup[] = [
      { value: number, records: [makeRecord("rec-2")] },
      { value: text, records: [makeRecord("rec-3")] },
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
    expect(groups?.map((group) => group.value)).toEqual([number, text]);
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

  it.each<[string, CollectionQueryInput, string, (typeof a)[], (typeof a)[]]>([
    ["an addition", {}, "tasks/d.md", [a, b, c], [a, b, c, makeRecord("d")]],
    [
      "leaving a filter",
      { filter: { field: "done", operator: "equals", value: false } },
      b.path,
      [b],
      [],
    ],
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

  it("keeps the edit when paging races a refresh in either order", async () => {
    const page = Promise.withResolvers<CollectionQueryResult>();
    const edit = Promise.withResolvers<CollectionQueryResult>();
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
});
