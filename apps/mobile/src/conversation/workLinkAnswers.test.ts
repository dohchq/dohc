import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { deferred, testServer, type Answer } from "../server/testServer";
import { createReadCache, createWorkspaceData, views } from "../server/workspaceData";
import { createWorkLinks, FOUND_MS, GATHER_MS, UNAVAILABLE_MS } from "./workLinkAnswers";

const ref = (index: number) => String(index).padStart(43, "r");
const plan = { kind: "file", path: "docs/plan.md" };
const moved = { ...plan, path: "moved.md" };
const path = "/sync/ws-a/ops/workReferences";
const reply = (references: Record<string, unknown>): Answer => ({
  status: 200,
  body: { ok: true, result: { ok: true, references } },
});

function conversation() {
  const server = testServer();
  const session = new AbortController();
  const signIn = {
    userId: "a",
    origin: server.origin,
    isCurrent: () => !session.signal.aborted,
    client: createServerClient({ ...server, token: "sample", signal: session.signal }),
  };
  const data = createWorkspaceData({ signIn, workspaceId: "ws-a", cache: createReadCache() });
  const changed = vi.fn();
  const links = createWorkLinks(signIn, data, changed);
  const reads = () => server.calls.filter((call) => call.path === path).map((call) => call.body);
  const reconnect = async () => {
    data.suspect();
    expect(data.feed().reach).toBe("offline");
    server.on("POST", "/sync/ws-a/ops/listFiles", {
      status: 200,
      body: { ok: true, cursor: "0.0.0", result: { ok: true, files: [], folders: [] } },
    });
    await data.refresh(views.files);
    expect(data.feed().reach).toBe("answering");
  };
  return { server, data, links, reads, reconnect, changed, session };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a conversation's work links", () => {
  it("ask together in one read, at most a batch at a time, and name where each opens", async () => {
    const { server, links, reads } = conversation();
    server.on("POST", path, reply({ [ref(0)]: plan }));
    const references = Array.from({ length: 70 }, (_, index) => ref(index));
    for (const reference of references) links.need(reference);
    links.need(ref(0));
    expect(links.answer(ref(0))).toBeUndefined();
    await vi.advanceTimersByTimeAsync(GATHER_MS * 2);
    expect(reads()).toEqual([
      { references: references.slice(0, 64) },
      { references: references.slice(64) },
    ]);
    expect(links.answer(ref(0))).toEqual(plan);
    expect(links.answer(ref(1))).toBeNull();
  });

  it("recover a visible link after a failed refresh without another mount", async () => {
    const { server, links, reads, changed } = conversation();
    server.on("POST", path, reply({ [ref(0)]: plan }), "offline", reply({ [ref(0)]: moved }));
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toEqual(plan);
    await vi.advanceTimersByTimeAsync(FOUND_MS + 1000);
    links.need(ref(0));
    expect(links.answer(ref(0))).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toBeUndefined();
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_MS + GATHER_MS);
    expect(links.answer(ref(0))).toEqual(moved);
    expect(reads()).toHaveLength(3);
  });

  it("retry only references still showing and share the read after reconnection", async () => {
    const { server, links, reads, reconnect } = conversation();
    server.on("POST", path, "offline", reply({ [ref(0)]: plan, [ref(1)]: null }));
    const leave = links.need(ref(0));
    links.need(ref(0));
    links.need(ref(1));
    const dismiss = links.need(ref(2));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    leave();
    dismiss();
    await reconnect();
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toEqual(plan);
    expect(links.answer(ref(1))).toBeNull();
    await reconnect();
    await vi.advanceTimersByTimeAsync(FOUND_MS);
    expect(reads()).toEqual([
      { references: [ref(0), ref(1), ref(2)] },
      { references: [ref(0), ref(1)] },
    ]);
  });

  it.each([reply({ [ref(0)]: null }), reply({}), { status: 403 }, { status: 404 }])(
    "keep a refusal closed through recovery and only refresh on a later mount (%j)",
    async (refused) => {
      const { server, links, reads, reconnect } = conversation();
      server.on("POST", path, reply({ [ref(0)]: plan }), refused, reply({ [ref(0)]: moved }));
      links.need(ref(0));
      await vi.advanceTimersByTimeAsync(GATHER_MS + FOUND_MS);
      links.need(ref(0));
      await vi.advanceTimersByTimeAsync(GATHER_MS);
      expect(links.answer(ref(0))).toBeNull();
      links.need(ref(0));
      await reconnect();
      await vi.advanceTimersByTimeAsync(UNAVAILABLE_MS);
      expect(reads()).toHaveLength(2);
      expect(links.answer(ref(0))).toBeNull();
      links.need(ref(0));
      await vi.advanceTimersByTimeAsync(GATHER_MS);
      expect(links.answer(ref(0))).toEqual(moved);
    },
  );

  it("stop retrying a busy server until the feed recovers, even with duplicate chips", async () => {
    const { server, links, reads, reconnect, data } = conversation();
    server.on("POST", path, { status: 503 });
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(FOUND_MS);
    links.need(ref(0));
    data.pause();
    await vi.advanceTimersByTimeAsync(FOUND_MS);
    expect(reads()).toHaveLength(4);
    server.on("POST", path, reply({ [ref(0)]: moved }));
    await reconnect();
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toEqual(moved);
  });

  it("give a late failure another chance when the feed recovered during the last attempt", async () => {
    const { server, links, reads, reconnect } = conversation();
    const last = deferred<Answer>();
    server.on(
      "POST",
      path,
      "offline",
      "offline",
      "offline",
      () => last.promise,
      reply({ [ref(0)]: plan }),
    );
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_MS);
    expect(reads()).toHaveLength(4);
    await reconnect();
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(reads()).toHaveLength(4);
    last.resolve("offline");
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_MS);
    expect(links.answer(ref(0))).toEqual(plan);
  });

  it.each(["close", "sign out", "switch workspace", "hide"])(
    "cancel queued retries on %s",
    async (action) => {
      const { server, links, reads, session, data } = conversation();
      server.on("POST", path, "offline");
      const hide = links.need(ref(0));
      await vi.advanceTimersByTimeAsync(GATHER_MS);
      if (action === "close") links.close();
      if (action === "sign out") session.abort();
      if (action === "switch workspace") {
        data.suspect();
        data.stop();
      }
      if (action === "hide") hide();
      await vi.advanceTimersByTimeAsync(FOUND_MS);
      expect(reads()).toHaveLength(1);
    },
  );

  it.each(["close", "sign out", "switch workspace"])("drop a late answer on %s", async (action) => {
    const { server, links, session, data, changed } = conversation();
    const late = deferred<Answer>();
    server.on("POST", path, () => late.promise);
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    if (action === "close") links.close();
    if (action === "sign out") session.abort();
    if (action === "switch workspace") data.stop();
    else expect(server.calls[0]?.signal.aborted).toBe(true);
    late.resolve(reply({ [ref(0)]: plan }));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
  });
});
