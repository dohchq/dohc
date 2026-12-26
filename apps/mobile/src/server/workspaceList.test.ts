import { describe, expect, it, vi } from "vitest";
import { type AccountWorkspace } from "./api";
import { createServerClient } from "./client";
import { deferred, testServer, type Answer } from "./testServer";
import { createWorkspaceList } from "./workspaceList";

const listed = (...workspaces: AccountWorkspace[]): Answer => ({
  status: 200,
  body: { ok: true, workspaces },
});
const A: AccountWorkspace = {
  workspaceId: "ws-a",
  name: "Trip",
  canOpen: true,
  showOnPhone: true,
};
const B: AccountWorkspace = {
  workspaceId: "ws-b",
  name: "Budget",
  canOpen: true,
  showOnPhone: true,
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

it("uses the newer list when a foreground reload overtakes an alert tap", async () => {
  const server = testServer();
  const first = deferred<Answer>();
  const second = deferred<Answer>();
  server.on(
    "GET",
    "/sync/account/workspaces",
    listed(A),
    () => first.promise,
    () => second.promise,
  );
  const list = await ready(server);
  const tap = list.fresh();
  list.reload();
  first.resolve(listed(A));
  await settled();
  second.resolve(listed(A, B));
  expect((await tap).map((item) => item.workspaceId)).toEqual(["ws-a", "ws-b"]);
});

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
});

describe("photos in a capture", () => {
  it("are offered once the server says so in this session, never from the list saved last", async () => {
    const server = testServer();
    const answer = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => answer.promise);
    const saved = [
      {
        workspaceId: "ws-a",
        name: "A",
        canOpen: true,
        showOnPhone: true,
        photoCaptureAvailable: true,
      },
    ];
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
        load: async () => saved,
        listed: () => undefined,
        loadChosen: async () => null,
        chose: () => undefined,
      },
    );
    const offered = () => {
      const state = list.state();
      return state.status === "ready" ? state.workspaces.map((w) => w.photoCaptureAvailable) : null;
    };
    list.reload();
    await vi.waitFor(() => expect(offered()).toEqual([undefined]));
    answer.resolve(listed({ ...A, photoCaptureAvailable: true }, B));
    await vi.waitFor(() => expect(offered()).toEqual([true, false]));
  });
});
