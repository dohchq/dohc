import { describe, expect, it, vi } from "vitest";
import { RoomUncheckedError, type LinkedRoom } from "./linkedRoom";
import { createLinkedRoomSync } from "./linkedRoomPosts";
import type { PushSharedChannelResult } from "@dohc/workspace-contracts/relay";

const ROOM: LinkedRoom = {
  roomShareId: "room-share",
  fileShareId: "canvas-share",
  ownerWorkspaceId: `share-source:v1:${"a".repeat(64)}`,
  channelWireId: "room-wire",
  granterUserId: "owner",
  recipientUserId: "ben",
  access: "read-write",
  grant: { grantId: "g2", generation: 2 },
};
const CHANNEL = { shareId: "room-share", channelWireId: "room-wire" };

function sync(answers: Array<LinkedRoom | null | Error> = [ROOM]) {
  const resolve = vi.fn(async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const client = {
    pullSharedChannel: vi.fn(async () => ({ fetched: 1, applied: 1, skipped: 0, nextCursor: 1 })),
    // As the engine does, it says where each named post stands.
    pushSharedChannel: vi.fn(
      async (input: { withhold?: true; posts?: string[] }): Promise<PushSharedChannelResult> => ({
        pushed: input.withhold ? 0 : (input.posts?.length ?? 0),
        posts: (input.posts ?? []).map((messageId) => ({
          messageId,
          state: input.withhold ? "withheld" : "sent",
        })),
      }),
    ),
  };
  const changed = vi.fn();
  const sync = createLinkedRoomSync({ changed });
  const relay = { resolve, client };
  const room = {
    read: (view: string) => sync.read(view, relay),
    send: (view: string) => sync.send(view, (push) => push(relay)),
    queued: (view: string, id: string) => sync.queued(view, id, ROOM),
    delivery: sync.delivery,
    deliveryChanges: sync.deliveryChanges,
  };
  return { room, sync, resolve, client, changed };
}

describe("a received canvas's Room on this device", () => {
  it("reads the Room by pulling only, and says the chat changed when the pull brought some", async () => {
    const { room, client, changed } = sync();
    await expect(room.read("view")).resolves.toEqual(ROOM);
    expect(client.pullSharedChannel).toHaveBeenCalledWith(CHANNEL);
    expect(client.pushSharedChannel).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledWith("view");
  });

  it("shows a post as waiting until it's sent, then as sent", async () => {
    const { room, client } = sync();
    room.queued("view", "m1");
    expect(room.delivery("view", "m1")).toBe("waiting");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({ ...CHANNEL, posts: ["m1"] });
    expect(room.delivery("view", "m1")).toBeUndefined();
  });

  it("counts each change in where this view's posts stand, and no send that moved none", async () => {
    const { room } = sync();
    expect(room.deliveryChanges("view")).toBe(0);
    room.queued("view", "m1");
    await room.send("view");
    expect(room.deliveryChanges("view")).toBe(2);
    await room.send("view");
    expect(room.deliveryChanges("view")).toBe(2);
    expect(room.deliveryChanges("other")).toBe(0);
  });

  it("marks a post not sent when its push fails, tells the caller, and sends it on the next try", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(new Error("relay down"));
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toThrow("relay down");
    expect(room.delivery("view", "m1")).toBe("not-sent");
    await room.send("view");
    expect(room.delivery("view", "m1")).toBeUndefined();
  });

  it("marks a post not sent when this account no longer reaches the canvas to send it", async () => {
    const { room, sync: rooms, client } = sync();
    room.queued("view", "m1");
    // The session changed after the post was saved.
    await rooms.send("view", async () => null);
    expect(room.delivery("view", "m1")).toBe("not-sent");
    await expect(
      rooms.send("view", async () => {
        throw new Error("signed out");
      }),
    ).rejects.toThrow("signed out");
    expect(room.delivery("view", "m1")).toBe("not-sent");
    expect(client.pushSharedChannel).not.toHaveBeenCalled();
    await room.send("view");
    expect(room.delivery("view", "m1")).toBeUndefined();
  });

  it("marks a post not sent when the server can't be reached to check the Room", async () => {
    const { room, client } = sync([new RoomUncheckedError()]);
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toBeInstanceOf(RoomUncheckedError);
    expect(room.delivery("view", "m1")).toBe("not-sent");
    expect(client.pushSharedChannel).not.toHaveBeenCalled();
  });

  it("sets a waiting post aside for good once the Room is read-only, and never sends it", async () => {
    const { room, client } = sync([{ ...ROOM, access: "read-only" }, ROOM]);
    room.queued("view", "m1");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...CHANNEL,
      withhold: true,
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("withheld");
    // Back at Comment: the engine sends only what came after.
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenLastCalledWith({ ...CHANNEL, posts: [] });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("sets waiting posts aside under the Room they were written in once it isn't open to this person", async () => {
    const { room, client } = sync([null]);
    room.queued("view", "m1");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...CHANNEL,
      withhold: true,
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("sends nothing for a reaction while an older post waits to send", async () => {
    const { room, sync: rooms, client, resolve } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(new Error("relay down"));
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toThrow("relay down");
    await rooms.send("view", (push) => push({ resolve, client }), { unlessPostsWait: true });
    expect(client.pushSharedChannel).toHaveBeenCalledTimes(1);
    expect(room.delivery("view", "m1")).toBe("not-sent");
  });

  it("sets posts aside for a refused write only when the Room doesn't take them", async () => {
    const { room, sync: rooms, client, resolve } = sync([ROOM, { ...ROOM, access: "read-only" }]);
    room.queued("view", "m1");
    const setAside = () =>
      rooms.send("view", (push) => push({ resolve, client }), { setAsideOnly: true });
    await setAside();
    expect(client.pushSharedChannel).not.toHaveBeenCalled();
    expect(room.delivery("view", "m1")).toBe("waiting");
    await setAside();
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...CHANNEL,
      withhold: true,
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("stops waiting if setting aside fails", async () => {
    const { room, client } = sync([{ ...ROOM, access: "read-only" }]);
    client.pushSharedChannel.mockRejectedValueOnce(new Error("engine closed"));
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toThrow("engine closed");
    expect(room.delivery("view", "m1")).toBe("not-sent");
  });

  it("labels each post by where the engine says it stands", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockResolvedValueOnce({
      pushed: 1,
      posts: [
        { messageId: "m1", state: "sent" },
        { messageId: "m2", state: "refused" },
        { messageId: "m3", state: "unanswered" },
        { messageId: "m4", state: "unsent" },
        { messageId: "m5", state: "withheld" },
      ],
    });
    for (const id of ["m1", "m2", "m3", "m4", "m5", "m6"]) room.queued("view", id);
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...CHANNEL,
      posts: ["m1", "m2", "m3", "m4", "m5", "m6"],
    });
    expect(room.delivery("view", "m1")).toBeUndefined();
    expect(room.delivery("view", "m2")).toBe("refused");
    // The relay may hold it, so it's never called not sent.
    expect(room.delivery("view", "m3")).toBe("waiting");
    expect(room.delivery("view", "m4")).toBe("not-sent");
    expect(room.delivery("view", "m5")).toBe("withheld");
    // The engine no longer has it.
    expect(room.delivery("view", "m6")).toBeUndefined();
  });

  it("labels a post written during a withheld push by the push that names it", async () => {
    const { room, client } = sync([{ ...ROOM, access: "read-only" }]);
    let finish!: () => void;
    client.pushSharedChannel.mockImplementationOnce(
      () =>
        new Promise(
          (done) =>
            (finish = () =>
              // The engine set both aside, and names the one it was asked about.
              done({ pushed: 0, posts: [{ messageId: "m1", state: "withheld" }] })),
        ),
    );
    room.queued("view", "m1");
    const first = room.send("view");
    await vi.waitFor(() => expect(client.pushSharedChannel).toHaveBeenCalledTimes(1));
    room.queued("view", "m2");
    finish();
    await first;
    expect(room.delivery("view", "m1")).toBe("withheld");
    expect(room.delivery("view", "m2")).toBe("waiting");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenLastCalledWith({
      ...CHANNEL,
      withhold: true,
      posts: ["m2"],
    });
    expect(room.delivery("view", "m2")).toBe("withheld");
  });

  it("sends one at a time for a view, and settles only the posts each send carried", async () => {
    const { room, client } = sync();
    let finish!: () => void;
    client.pushSharedChannel.mockImplementationOnce(
      () =>
        new Promise(
          (done) =>
            (finish = () => done({ pushed: 1, posts: [{ messageId: "m1", state: "sent" }] })),
        ),
    );
    room.queued("view", "m1");
    const first = room.send("view");
    await vi.waitFor(() => expect(client.pushSharedChannel).toHaveBeenCalledTimes(1));
    room.queued("view", "m2");
    const second = room.send("view");
    // Every step the second send could take without the first finishing.
    await new Promise((settled) => setTimeout(settled, 0));
    expect(client.pushSharedChannel).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, second]);
    expect(client.pushSharedChannel).toHaveBeenCalledTimes(2);
    expect(room.delivery("view", "m1")).toBeUndefined();
    expect(room.delivery("view", "m2")).toBeUndefined();
  });

  it("counts a post written while the Room is checked as carried by the push after it", async () => {
    const { room, resolve, client } = sync([new RoomUncheckedError()]);
    let answer!: (room: LinkedRoom) => void;
    resolve.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    room.queued("view", "m1");
    const first = room.send("view");
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    room.queued("view", "m2");
    const second = room.send("view");
    answer(ROOM);
    await first;
    expect(client.pushSharedChannel).toHaveBeenCalledTimes(1);
    // The next send can't check the Room, and has nothing of its own to mark.
    await expect(second).rejects.toThrow(RoomUncheckedError);
    expect(room.delivery("view", "m1")).toBeUndefined();
    expect(room.delivery("view", "m2")).toBeUndefined();
  });

  it("keeps a post written while a send runs waiting for the next one", async () => {
    const { room, client } = sync();
    let finish!: () => void;
    client.pushSharedChannel.mockImplementationOnce(
      () =>
        new Promise(
          (done) =>
            (finish = () => done({ pushed: 1, posts: [{ messageId: "m1", state: "sent" }] })),
        ),
    );
    room.queued("view", "m1");
    const sending = room.send("view");
    await vi.waitFor(() => expect(client.pushSharedChannel).toHaveBeenCalled());
    room.queued("view", "m2");
    finish();
    await sending;
    expect(room.delivery("view", "m1")).toBeUndefined();
    expect(room.delivery("view", "m2")).toBe("waiting");
  });
});
