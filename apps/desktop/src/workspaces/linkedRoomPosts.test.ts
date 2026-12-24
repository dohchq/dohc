import { describe, expect, it, vi } from "vitest";
import { RoomUncheckedError, type LinkedRoom } from "./linkedRoom";
import { createLinkedRoomSync, type LinkedRoomRelay } from "./linkedRoomPosts";
import {
  SharedChannelPushError,
  type PushSharedChannelResult,
  type RoomPushMode,
} from "@dohc/workspace-contracts/relay";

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
const SEND = { ...CHANNEL, mode: "send" };

function sync(answers: Array<LinkedRoom | null | Error> = [ROOM]) {
  const resolve = vi.fn(async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  // The posts saved in the Room, and where the engine has them.
  const saved = new Map<string, "unsent" | "sent" | "withheld">();
  const client = {
    pullSharedChannel: vi.fn(async () => ({ fetched: 1, applied: 1, skipped: 0, nextCursor: 1 })),
    // As the engine does, a send sends every unsent post, a withhold sets
    // every one aside, and it says where each named post stands.
    pushSharedChannel: vi.fn(
      async (input: {
        mode?: RoomPushMode;
        withhold?: true;
        posts?: string[];
      }): Promise<PushSharedChannelResult> => {
        const moves = input.withhold ? "withheld" : input.mode === "send" ? "sent" : null;
        let pushed = 0;
        for (const [id, state] of saved)
          if (moves && state === "unsent") {
            saved.set(id, moves);
            if (moves === "sent") pushed++;
          }
        return {
          pushed,
          posts: (input.posts ?? []).map((messageId) => ({
            messageId,
            state: saved.get(messageId) ?? "unsent",
          })),
        };
      },
    ),
  };
  const changed = vi.fn();
  const relay: LinkedRoomRelay = { resolve, client };
  // Runs the push while this account reaches the canvas.
  const reach = vi.fn(
    async (_view: string, push: (relay: LinkedRoomRelay) => Promise<void>): Promise<unknown> =>
      await push(relay),
  );
  const sync = createLinkedRoomSync({ changed, reach });
  const room = {
    read: (view: string) => sync.read(view, relay),
    send: (view: string, mode: RoomPushMode = "send") => sync.send(view, mode),
    queued: (view: string, id: string) => {
      saved.set(id, "unsent");
      sync.queued(view, id, ROOM);
    },
    delivery: sync.delivery,
    deliveryChanges: sync.deliveryChanges,
  };
  return { room, sync, resolve, client, changed, reach };
}

// The engine's answer for a push that failed part way, naming where each post stands.
const failedWith = (posts: PushSharedChannelResult["posts"] & object) =>
  new SharedChannelPushError(posts, { cause: new Error("relay down") });

describe("a received canvas's Room on this device", () => {
  it("reads the Room by pulling only, and says the chat changed when the pull brought some", async () => {
    const { room, client, changed } = sync();
    await expect(room.read("view")).resolves.toEqual(ROOM);
    expect(client.pullSharedChannel).toHaveBeenCalledWith(expect.objectContaining(CHANNEL));
    expect(client.pushSharedChannel).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledWith("view");
  });

  it("waits for news from where its last read ended, and reads only when there is some", async () => {
    const { sync: rooms, resolve, client } = sync();
    const relay = { resolve, client };
    const read = () => rooms.read("view", relay);
    const wait = vi.fn(async () => false);
    const { signal } = new AbortController();
    // A view that shows no Room waits on none.
    expect(await rooms.follow("view", wait, read, signal)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
    await read();
    expect(await rooms.follow("view", wait, read, signal)).toBe(false);
    expect(wait).toHaveBeenCalledWith("room-share", 1, expect.any(Function));
    expect(client.pullSharedChannel).toHaveBeenCalledOnce();
    wait.mockResolvedValue(true);
    expect(await rooms.follow("view", wait, read, signal)).toBe(true);
    expect(client.pullSharedChannel).toHaveBeenCalledTimes(2);
  });

  it("reads nothing once the wait that brought news is no longer wanted", async () => {
    const { sync: rooms, resolve, client } = sync();
    const relay = { resolve, client };
    await rooms.read("view", relay);
    const end = new AbortController();
    const read = vi.fn(async () => undefined);
    const news = async () => {
      end.abort();
      return true;
    };
    expect(await rooms.follow("view", news, read, end.signal)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("goes on from where its last wait got to, and gives the read its signal", async () => {
    const { sync: rooms, resolve, client } = sync();
    await rooms.read("view", { resolve, client });
    const { signal } = new AbortController();
    const since: number[] = [];
    const wait = async (_share: string, from: number, reached: (since: number) => void) => {
      since.push(from);
      reached(from + 5);
      return from > 1;
    };
    const read = vi.fn(async () => undefined);
    await rooms.follow("view", wait, read, signal);
    await rooms.follow("view", wait, read, signal);
    expect(since).toEqual([1, 6]);
    expect(read).toHaveBeenCalledExactlyOnceWith(signal);
  });

  it("shows the messages a stopped read had already brought in", async () => {
    const { sync: rooms, resolve, client, changed } = sync();
    const stopped = client.pullSharedChannel as unknown as ReturnType<typeof vi.fn>;
    stopped.mockImplementationOnce(async ({ onApplied }: { onApplied?: () => void }) => {
      onApplied?.();
      throw new DOMException("Aborted", "AbortError");
    });
    await expect(rooms.read("view", { resolve, client })).rejects.toThrow("Aborted");
    expect(changed).toHaveBeenCalledExactlyOnceWith("view");
  });

  it("shows a post as waiting until it's sent, then as sent", async () => {
    const { room, client } = sync();
    room.queued("view", "m1");
    expect(room.delivery("view", "m1")).toBe("waiting");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({ ...SEND, posts: ["m1"] });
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

  it("marks a post not sent when the engine says its push failed before it went, and sends it on the next try", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(
      failedWith([{ messageId: "m1", state: "unsent" }]),
    );
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toThrow("relay down");
    expect(room.delivery("view", "m1")).toBe("not-sent");
    await room.send("view");
    expect(room.delivery("view", "m1")).toBeUndefined();
  });

  it("labels each post by where a failed push says it stands", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(
      failedWith([
        { messageId: "m1", state: "sent" },
        { messageId: "m2", state: "refused" },
        { messageId: "m3", state: "unanswered" },
        { messageId: "m4", state: "unsent" },
      ]),
    );
    for (const id of ["m1", "m2", "m3", "m4", "m5"]) room.queued("view", id);
    await expect(room.send("view")).rejects.toBeInstanceOf(SharedChannelPushError);
    expect(room.delivery("view", "m1")).toBeUndefined();
    expect(room.delivery("view", "m2")).toBe("refused");
    expect(room.delivery("view", "m3")).toBe("unanswered");
    expect(room.delivery("view", "m4")).toBe("not-sent");
    // The engine no longer has it, so it isn't called sent.
    expect(room.delivery("view", "m5")).toBe("not-sent");
  });

  it("keeps a post waiting when its push started and nothing said where it stands", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(new Error("engine closed"));
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toThrow("engine closed");
    // The relay may have it.
    expect(room.delivery("view", "m1")).toBe("unanswered");
  });

  it("asks again about a post the relay may hold, and settles it when Try again sends it", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(
      failedWith([{ messageId: "m1", state: "unanswered" }]),
    );
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toBeInstanceOf(SharedChannelPushError);
    expect(room.delivery("view", "m1")).toBe("unanswered");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenLastCalledWith({ ...SEND, posts: ["m1"] });
    expect(room.delivery("view", "m1")).toBeUndefined();
  });

  it("keeps a post the relay may hold waiting when a later send can't check the Room", async () => {
    const { room, client } = sync([ROOM, new RoomUncheckedError()]);
    client.pushSharedChannel.mockRejectedValueOnce(
      failedWith([{ messageId: "m1", state: "unanswered" }]),
    );
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toBeInstanceOf(SharedChannelPushError);
    expect(room.delivery("view", "m1")).toBe("unanswered");
    await expect(room.send("view")).rejects.toBeInstanceOf(RoomUncheckedError);
    expect(room.delivery("view", "m1")).toBe("unanswered");
  });

  it("marks a post not sent when this account no longer reaches the canvas to send it", async () => {
    const { room, client, reach } = sync();
    room.queued("view", "m1");
    // The session changed after the post was saved.
    reach.mockResolvedValueOnce(null);
    await room.send("view");
    expect(room.delivery("view", "m1")).toBe("not-sent");
    reach.mockRejectedValueOnce(new Error("signed out"));
    await expect(room.send("view")).rejects.toThrow("signed out");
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
      ...SEND,
      withhold: true,
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("withheld");
    // Back at Comment: the engine sends only what came after.
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenLastCalledWith({ ...SEND, posts: [] });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("sets waiting posts aside under the Room they were written in once it isn't open to this person", async () => {
    const { room, client } = sync([null]);
    room.queued("view", "m1");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...SEND,
      withhold: true,
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("asks the engine to send a reaction only if no older post waits, and keeps that post not sent", async () => {
    const { room, client } = sync();
    client.pushSharedChannel.mockRejectedValueOnce(
      failedWith([{ messageId: "m1", state: "unsent" }]),
    );
    room.queued("view", "m1");
    await expect(room.send("view")).rejects.toThrow("relay down");
    // The engine holds the reaction behind the post, and says the post is still unsent.
    client.pushSharedChannel.mockResolvedValueOnce({
      pushed: 0,
      posts: [{ messageId: "m1", state: "unsent" }],
    });
    await room.send("view", "unlessPostsWait");
    expect(client.pushSharedChannel).toHaveBeenLastCalledWith({
      ...CHANNEL,
      mode: "unlessPostsWait",
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("not-sent");
  });

  it("keeps a post waiting for its own send when a reaction or a refused write doesn't send it", async () => {
    const { room, client } = sync();
    room.queued("view", "m1");
    await room.send("view", "setAsideOnly");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...CHANNEL,
      mode: "setAsideOnly",
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("waiting");
    client.pushSharedChannel.mockResolvedValueOnce({
      pushed: 0,
      posts: [{ messageId: "m1", state: "unsent" }],
    });
    await room.send("view", "unlessPostsWait");
    expect(room.delivery("view", "m1")).toBe("waiting");
  });

  it("asks the engine to set posts aside for a refused write, and labels them by its answer", async () => {
    const { room, client } = sync([{ ...ROOM, access: "read-only" }]);
    room.queued("view", "m1");
    await room.send("view", "setAsideOnly");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({
      ...CHANNEL,
      mode: "setAsideOnly",
      withhold: true,
      posts: ["m1"],
    });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("asks about at most 1,000 posts in each push, and settles every one", async () => {
    const { room, client } = sync();
    const ids = Array.from({ length: 1001 }, (_, index) => `m${index}`);
    for (const id of ids) room.queued("view", id);
    await room.send("view");
    const calls = client.pushSharedChannel.mock.calls.map(([input]) => input);
    expect(calls.map((input) => input.posts?.length)).toEqual([1000, 1]);
    // Only the first sends; the rest ask where their posts stand.
    expect(calls.map((input) => input.mode)).toEqual(["send", "setAsideOnly"]);
    expect(calls.flatMap((input) => input.posts)).toEqual(ids);
    // The first push sent all 1,001, and the second says the last one went.
    expect(ids.filter((id) => room.delivery("view", id) !== undefined)).toEqual([]);
    expect(room.deliveryChanges("view")).toBe(1002);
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
      ...SEND,
      posts: ["m1", "m2", "m3", "m4", "m5", "m6"],
    });
    expect(room.delivery("view", "m1")).toBeUndefined();
    expect(room.delivery("view", "m2")).toBe("refused");
    // The relay may hold it, so it's never called not sent.
    expect(room.delivery("view", "m3")).toBe("unanswered");
    expect(room.delivery("view", "m4")).toBe("not-sent");
    expect(room.delivery("view", "m5")).toBe("withheld");
    // The engine doesn't have it, so it isn't called sent.
    expect(room.delivery("view", "m6")).toBe("not-sent");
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
      ...SEND,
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
