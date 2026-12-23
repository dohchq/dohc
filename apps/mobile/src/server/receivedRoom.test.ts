import { describe, expect, it, vi } from "vitest";
import { createServerClient, requestGenerations } from "./client";
import { readRoom } from "./receivedRoom";
import { testServer, deferred, type Answer } from "./testServer";

const path = "/sync/account/received-canvases/share-a/room";
const empty = { ok: true, olderCursor: 17, messages: [] };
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
      { status: 200, body: { ...empty, olderCursor: null } },
      { status: 200, body: empty },
    );
    const first = await readRoom(client, "share-a", null, signal);
    expect(first.messages).toEqual([]);
    expect((await readRoom(client, "share-a", first.olderCursor, signal)).olderCursor).toBeNull();
    await expect(readRoom(client, "share-a", first.olderCursor, signal)).rejects.toMatchObject({
      problem: "invalid",
    });
  });
  it("treats a Room that ended separately from sign-out", async () => {
    const { server, client, signal, onSignedOut } = setup();
    server.on("GET", path, { status: 404 });
    await expect(readRoom(client, "share-a", null, signal)).rejects.toMatchObject({
      problem: "not-found",
    });
    expect(onSignedOut).not.toHaveBeenCalled();
  });
  it("cancels a superseded read before showing the current page", async () => {
    const { server, client } = setup();
    const wait = deferred<Answer>();
    server.on("GET", path, () => wait.promise, {
      status: 200,
      body: { ...empty, olderCursor: null },
    });
    const reads = requestGenerations();
    const first = reads.nextAbortable();
    const old = readRoom(client, "share-a", null, first.signal);
    const latest = reads.nextAbortable();
    await expect(old).rejects.toMatchObject({ problem: "cancelled" });
    expect((await readRoom(client, "share-a", null, latest.signal)).olderCursor).toBeNull();
    wait.resolve({ status: 200, body: empty });
    expect(reads.isLatest(first.id)).toBe(false);
  });
});
