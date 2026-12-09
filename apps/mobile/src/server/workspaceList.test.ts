import { describe, expect, it, vi } from "vitest";
import { accountWorkspace, type AccountWorkspace } from "./api";
import { createServerClient } from "./client";
import { deferred, testServer, type Answer } from "./testServer";
import { createWorkspaceList, isJoined, workspaceGroups } from "./workspaceList";

const listed = (...workspaces: AccountWorkspace[]): Answer => ({
  status: 200,
  body: { ok: true, workspaces },
});
const A: AccountWorkspace = {
  workspaceId: "ws-a",
  name: "Trip",
  canOpen: true,
  showOnPhone: true,
  role: "owner",
};
const B: AccountWorkspace = {
  workspaceId: "ws-b",
  name: "Budget",
  canOpen: true,
  showOnPhone: true,
  role: "owner",
};
const changed = (workspaceId: string, showOnPhone: boolean): Answer => ({
  status: 200,
  body: { ok: true, workspaceId, showOnPhone },
});

/** Lets every answer already given reach the list: no timer, only the macrotask after the answers' callbacks. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

async function ready(server: ReturnType<typeof testServer>) {
  const list = createWorkspaceList({
    client: createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: new AbortController().signal,
    }),
    isCurrent: () => true,
  });
  list.reload();
  await vi.waitFor(() => expect(list.state().status).toBe("ready"));
  return list;
}

function shown(list: ReturnType<typeof createWorkspaceList>) {
  const state = list.state();
  if (state.status !== "ready") throw new Error(`expected ready, got ${state.status}`);
  return {
    values: Object.fromEntries(
      state.workspaces.map((entry) => [entry.workspaceId, entry.showOnPhone]),
    ),
    pending: [...state.pending],
    problem: state.problem,
  };
}

describe("Show on phone", () => {
  it("takes one change per workspace at a time, and keeps each answer when they arrive in reverse order", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", listed(A, B));
    const list = await ready(server);
    const answerA = deferred<Answer>();
    const answerB = deferred<Answer>();
    server.on("PATCH", "/sync/account/workspaces/ws-a", () => answerA.promise);
    server.on("PATCH", "/sync/account/workspaces/ws-b", () => answerB.promise);
    list.setShowOnPhone("ws-a", false);
    list.setShowOnPhone("ws-a", true);
    list.setShowOnPhone("ws-b", false);
    expect(shown(list)).toEqual({
      values: { "ws-a": false, "ws-b": false },
      pending: ["ws-a", "ws-b"],
      problem: null,
    });
    expect(server.paths().filter((path) => path.startsWith("PATCH"))).toHaveLength(2);

    server.on(
      "GET",
      "/sync/account/workspaces",
      listed({ ...A, showOnPhone: false }, { ...B, showOnPhone: false }),
    );
    answerB.resolve(changed("ws-b", false));
    await vi.waitFor(() => expect(shown(list).pending).toEqual(["ws-a"]));
    answerA.resolve(changed("ws-a", false));
    await vi.waitFor(() => expect(shown(list).pending).toEqual([]));
    await vi.waitFor(() =>
      expect(server.paths().filter((path) => path === "GET /sync/account/workspaces")).toHaveLength(
        2,
      ),
    );
    expect(shown(list).values).toEqual({ "ws-a": false, "ws-b": false });
  });

  it("goes back to the value the server last confirmed when a change fails", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", listed(A));
    const list = await ready(server);
    server.on("PATCH", "/sync/account/workspaces/ws-a", "offline");
    list.setShowOnPhone("ws-a", false);
    await vi.waitFor(() =>
      expect(shown(list)).toEqual({ values: { "ws-a": true }, pending: [], problem: "offline" }),
    );
    await vi.waitFor(() =>
      expect(server.paths().filter((path) => path === "GET /sync/account/workspaces")).toHaveLength(
        2,
      ),
    );
    expect(shown(list).problem).toBe("offline");
  });

  it("drops a list read that started before a change, and reads again after it", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", listed(A));
    const list = await ready(server);
    const staleRead = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => staleRead.promise);
    list.reload();
    await vi.waitFor(() =>
      expect(server.paths().filter((path) => path === "GET /sync/account/workspaces")).toHaveLength(
        2,
      ),
    );
    const answer = deferred<Answer>();
    server.on("PATCH", "/sync/account/workspaces/ws-a", () => answer.promise);
    list.setShowOnPhone("ws-a", false);
    staleRead.resolve(listed(A));
    await settled();
    expect(shown(list).values).toEqual({ "ws-a": false });
    server.on("GET", "/sync/account/workspaces", listed({ ...A, showOnPhone: false }));
    answer.resolve(changed("ws-a", false));
    await vi.waitFor(() =>
      expect(server.paths().filter((path) => path === "GET /sync/account/workspaces")).toHaveLength(
        3,
      ),
    );
    await vi.waitFor(() =>
      expect(shown(list)).toEqual({ values: { "ws-a": false }, pending: [], problem: null }),
    );
  });
});

describe("a read again", () => {
  it("keeps the list and tells no one when the server answers the same list, and updates on a change", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", listed(A, B));
    const list = await ready(server);
    const before = list.state();
    const told = vi.fn();
    list.subscribe(told);
    list.reload();
    await vi.waitFor(() => expect(server.paths()).toHaveLength(2));
    await settled();
    expect(list.state()).toBe(before);
    expect(told).not.toHaveBeenCalled();

    server.on("GET", "/sync/account/workspaces", listed(A, { ...B, name: "Costs" }));
    list.reload();
    await vi.waitFor(() => expect(told).toHaveBeenCalledOnce());
    expect(list.state()).toMatchObject({ workspaces: [A, { ...B, name: "Costs" }] });
  });

  it("saves the list once while the server answers the same list, and again when it changes", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", listed(A, B));
    const saves: (readonly AccountWorkspace[])[] = [];
    const list = createWorkspaceList(
      {
        client: createServerClient({
          origin: server.origin,
          token: "tok",
          fetch: server.fetch,
          signal: new AbortController().signal,
        }),
        isCurrent: () => true,
      },
      {
        // The list saved by an earlier run is the same: the first server answer still saves it.
        load: async () => [A, B],
        listed: (workspaces) => void saves.push(workspaces),
        loadChosen: async () => null,
        chose: () => {},
      },
    );
    list.reload();
    await vi.waitFor(() => expect(saves).toEqual([[A, B]]));
    for (const reads of [2, 3]) {
      list.reload();
      await vi.waitFor(() => expect(server.paths()).toHaveLength(reads));
      await settled();
    }
    expect(saves).toEqual([[A, B]]);

    server.on("GET", "/sync/account/workspaces", listed(A, { ...B, name: "Costs" }));
    list.reload();
    await vi.waitFor(() =>
      expect(saves).toEqual([
        [A, B],
        [A, { ...B, name: "Costs" }],
      ]),
    );
  });

  it("retries saving an unchanged list after a failed cache write", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", listed(A, B));
    let attempts = 0;
    const list = createWorkspaceList(
      {
        client: createServerClient({
          origin: server.origin,
          token: "tok",
          fetch: server.fetch,
          signal: new AbortController().signal,
        }),
        isCurrent: () => true,
      },
      {
        load: async () => null,
        listed: async () => {
          attempts += 1;
          return attempts > 1;
        },
        loadChosen: async () => null,
        chose: () => {},
      },
    );
    list.reload();
    await vi.waitFor(() => expect(attempts).toBe(1));
    await settled();

    // First write returned false, so the next identical server answer retries saving.
    list.reload();
    await vi.waitFor(() => expect(attempts).toBe(2));
    await settled();

    // Second write succeeded, so a third identical server answer skips saving.
    list.reload();
    await vi.waitFor(() => expect(server.paths()).toHaveLength(3));
    await settled();
    expect(attempts).toBe(2);
  });

  it("sends If-None-Match on reload and fresh, keeps state on 304, updates on 200, and clears ETag on error or toggle", async () => {
    const server = testServer();
    server.on(
      "GET",
      "/sync/account/workspaces",
      { status: 200, body: { ok: true, workspaces: [A, B] }, headers: { etag: '"e1"' } },
      { status: 304, headers: { etag: '"e1"' } },
      { status: 304, headers: { etag: '"e1"' } },
      {
        status: 200,
        body: { ok: true, workspaces: [A, { ...B, name: "Costs" }] },
        headers: { etag: '"e2"' },
      },
      "offline",
      {
        status: 200,
        body: { ok: true, workspaces: [A, { ...B, name: "Costs" }] },
        headers: { etag: '"e2"' },
      },
    );
    const list = await ready(server);
    expect(server.calls[0]!.headers["if-none-match"]).toBeUndefined();
    const before = list.state();
    const told = vi.fn();
    list.subscribe(told);

    // Reload -> sends If-None-Match, gets 304, preserves state without notifying subscribers.
    list.reload();
    await vi.waitFor(() => expect(server.calls).toHaveLength(2));
    await settled();
    expect(server.calls[1]!.headers["if-none-match"]).toBe('"e1"');
    expect(list.state()).toBe(before);
    expect(told).not.toHaveBeenCalled();

    // fresh() -> also sends If-None-Match, gets 304, preserves state.
    await list.fresh();
    expect(server.calls[2]!.headers["if-none-match"]).toBe('"e1"');
    expect(list.state()).toBe(before);

    // Next reload returns 200 with changed workspace and new ETag -> updates state.
    list.reload();
    await vi.waitFor(() => expect(told).toHaveBeenCalledOnce());
    expect(server.calls[3]!.headers["if-none-match"]).toBe('"e1"');
    expect(list.state()).toMatchObject({ workspaces: [A, { ...B, name: "Costs" }] });

    // Offline failure clears cached ETag so the next reload does not send If-None-Match.
    list.reload();
    await vi.waitFor(() => expect(shown(list).problem).toBe("offline"));
    list.reload();
    await vi.waitFor(() => expect(server.calls).toHaveLength(6));
    expect(server.calls[5]!.headers["if-none-match"]).toBeUndefined();
  });
});

describe("the list's groups", () => {
  it("puts the account's own workspaces first and those it joined after, and tells a joined one apart", () => {
    const joined: AccountWorkspace = { ...B, workspaceId: "ws-c", role: "admin" };
    expect(workspaceGroups([joined, A, B])).toEqual({ own: [A, B], shared: [joined] });
    expect(isJoined([A, joined], "ws-c")).toBe(true);
    expect(isJoined([A, joined], "ws-a")).toBe(false);
    expect(isJoined([A], "ws-missing")).toBe(false);
  });

  it("takes a row only with a role it knows", () => {
    expect(accountWorkspace({ ...A, role: "member" })).toEqual({ ...A, role: "member" });
    const { role: _role, ...roleless } = A;
    expect(accountWorkspace(roleless)).toBeNull();
    expect(accountWorkspace({ ...A, role: "guest" })).toBeNull();
  });
});
