import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { testServer, type Answer } from "../server/testServer";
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

  it("check the Collections list again as a Collection link shows, so a rename elsewhere reaches its name", async () => {
    const { server, data, links } = conversation();
    const sheet = { kind: "collection", datasetId: "d-1", tableId: "t-1" };
    server.on("POST", path, reply({ [ref(0)]: sheet }));
    let name = "Sign-ups";
    server.on("POST", "/sync/ws-a/ops/collections", () => ({
      status: 200,
      body: {
        ok: true,
        cursor: "0.0.0",
        result: { collections: [{ datasetId: "d-1", name }], nextCursor: null },
      },
    }));
    const lists = () => server.calls.filter((call) => call.path.endsWith("/collections")).length;
    const named = () => data.state(views.collections).value?.[0]?.name;
    // Home keeps the list open, and read it once.
    data.subscribe(views.collections, () => {});
    await vi.waitFor(() => expect(named()).toBe("Sign-ups"));
    const hide = links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toEqual(sheet);

    // Renamed on the desktop, which no change feed reports. The chat shows again later, without Home.
    name = "Registrations";
    hide();
    await vi.advanceTimersByTimeAsync(FOUND_MS);
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    await vi.waitFor(() => expect(named()).toBe("Registrations"));
    expect(lists()).toBe(2);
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
});
