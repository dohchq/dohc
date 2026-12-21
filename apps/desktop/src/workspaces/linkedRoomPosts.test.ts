import { describe, expect, it, vi } from "vitest";
import { RoomUncheckedError, type LinkedRoom } from "./linkedRoom";
import { createLinkedRoomSync } from "./linkedRoomPosts";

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
    pushSharedChannel: vi.fn(async (_input: { withhold?: true }) => ({ pushed: 1 })),
  };
  const changed = vi.fn();
  const sync = createLinkedRoomSync({ changed });
  const relay = { resolve, client };
  const room = {
    read: (view: string) => sync.read(view, relay),
    send: (view: string) => sync.send(view, relay),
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
    expect(client.pushSharedChannel).toHaveBeenCalledWith(CHANNEL);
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
    expect(client.pushSharedChannel).toHaveBeenCalledWith({ ...CHANNEL, withhold: true });
    expect(room.delivery("view", "m1")).toBe("withheld");
    // Back at Comment: the engine sends only what came after.
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenLastCalledWith(CHANNEL);
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("sets waiting posts aside under the Room they were written in once it isn't open to this person", async () => {
    const { room, client } = sync([null]);
    room.queued("view", "m1");
    await room.send("view");
    expect(client.pushSharedChannel).toHaveBeenCalledWith({ ...CHANNEL, withhold: true });
    expect(room.delivery("view", "m1")).toBe("withheld");
  });

  it("keeps a post written while a send runs waiting for the next one", async () => {
    const { room, client } = sync();
    let finish!: () => void;
    client.pushSharedChannel.mockImplementationOnce(
      () => new Promise((done) => (finish = () => done({ pushed: 1 }))),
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
