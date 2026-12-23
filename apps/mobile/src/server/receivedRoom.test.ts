import { describe, expect, it, vi } from "vitest";
import { createServerClient, requestGenerations } from "./client";
import { readRoom, postRoom } from "./receivedRoom";
import { testServer, deferred, type Answer } from "./testServer";

const path = "/sync/account/received-canvases/share-a/room";
const empty = { ok: true, olderCursor: 17, canPost: true, messages: [] };
function setup() {
  const server = testServer();
  const signal = new AbortController().signal;
  const onSignedOut = vi.fn();
  const client = createServerClient({ ...server, token: "phone", signal, onSignedOut });
  return { server, client, signal, onSignedOut };
}

describe("named Room on a phone", () => {
  it("continues a sparse page and refuses a cursor that does not move", async () => {
    const { server, client, signal } = setup();
    server.on("GET", path, { status: 200, body: empty });
    server.on(
      "GET",
      path + "?before=17",
      { status: 200, body: { ...empty, canPost: false, olderCursor: null } },
      { status: 200, body: empty },
    );
    const first = await readRoom(client, "share-a", null, signal);
    expect(first.messages).toEqual([]);
    expect((await readRoom(client, "share-a", first.olderCursor, signal)).canPost).toBe(false);
    await expect(readRoom(client, "share-a", first.olderCursor, signal)).rejects.toMatchObject({
      problem: "invalid",
    });
  });
  it("reads a Room from a server that doesn't take phone posts", async () => {
    const { server, client, signal } = setup();
    server.on("GET", path, { status: 200, body: { ok: true, olderCursor: null, messages: [] } });
    expect((await readRoom(client, "share-a", null, signal)).canPost).toBe(false);
  });
  it("sends no author, retries the exact draft on request and treats removal separately from sign-out", async () => {
    const { server, client, signal, onSignedOut } = setup();
    server.on(
      "POST",
      path,
      "offline",
      { status: 200, body: { ok: true, messageId: "saved" } },
      { status: 404 },
    );
    const draft = { id: "one", body: "Got it" };
    const send = () => postRoom(client, "share-a", draft, signal);
    await expect(send()).rejects.toMatchObject({ problem: "offline" });
    expect(server.calls).toHaveLength(1);
    await expect(send()).resolves.toMatchObject({ messageId: "saved" });
    expect(server.calls.map((call) => call.body)).toEqual([draft, draft]);
    await expect(send()).rejects.toMatchObject({ problem: "not-found" });
    expect(onSignedOut).not.toHaveBeenCalled();
  });
  it("cancels a superseded read before showing current rights", async () => {
    const { server, client } = setup();
    const wait = deferred<Answer>();
    server.on("GET", path, () => wait.promise, { status: 200, body: { ...empty, canPost: false } });
    const reads = requestGenerations();
    const first = reads.nextAbortable();
    const old = readRoom(client, "share-a", null, first.signal);
    const latest = reads.nextAbortable();
    await expect(old).rejects.toMatchObject({ problem: "cancelled" });
    expect((await readRoom(client, "share-a", null, latest.signal)).canPost).toBe(false);
    wait.resolve({ status: 200, body: empty });
    expect(reads.isLatest(first.id)).toBe(false);
  });
});
