import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import { pullLinkedRoom, type LinkedRoom } from "./linkedRoom";

/**
 * Where a post this person wrote in a received canvas's Room stands on this
 * device: waiting for its send, not sent after one failed, or withheld for
 * good because the Room became read-only for them first. A sent post has none.
 */
export type RoomPostDelivery = "waiting" | "not-sent" | "withheld";

export interface LinkedRoomRelay {
  // The Room as the relay states it now (`resolveLinkedRoom`).
  resolve(): Promise<LinkedRoom | null>;
  client: Pick<EngineRelayWorkspaceClient, "pullSharedChannel" | "pushSharedChannel">;
}

/**
 * A received canvas's Room kept in step with the relay. A read only pulls.
 * A send pushes this view's own posts while the Room takes them, and at any
 * other answer sets every waiting one aside so no later send carries it.
 */
export function createLinkedRoomSync(dependencies: {
  // The view's chat changed: a pull brought posts, or a post's delivery moved.
  changed(viewWorkspaceId: string): void;
}) {
  const posts = new Map<string, Map<string, RoomPostDelivery>>();
  // The Room each view last confirmed, to withhold under once it closes.
  const known = new Map<string, LinkedRoom>();
  // How many times where a view's posts stand has changed. No message in the
  // store changes with it, so the view's thread revisions count it instead.
  const changes = new Map<string, number>();
  const postsOf = (view: string) => posts.get(view) ?? new Map<string, RoomPostDelivery>();

  async function resolve(view: string, relay: LinkedRoomRelay) {
    const room = await relay.resolve();
    if (room) known.set(view, room);
    return room;
  }
  function settle(view: string, ids: string[], delivery: RoomPostDelivery | null) {
    const held = postsOf(view);
    for (const id of ids) {
      if (delivery) held.set(id, delivery);
      else held.delete(id);
    }
    posts.set(view, held);
    if (ids.length === 0) return;
    changes.set(view, (changes.get(view) ?? 0) + 1);
    dependencies.changed(view);
  }

  return {
    async read(view: string, relay: LinkedRoomRelay): Promise<LinkedRoom | null> {
      const room = await resolve(view, relay);
      if (!room) return null;
      if ((await pullLinkedRoom(relay.client, room)).applied > 0) dependencies.changed(view);
      return room;
    },
    // A post saved in the Room it was admitted under, waiting for its send.
    queued(view: string, messageId: string, room: LinkedRoom) {
      known.set(view, room);
      settle(view, [messageId], "waiting");
    },
    delivery(view: string, messageId: string): RoomPostDelivery | undefined {
      return posts.get(view)?.get(messageId);
    },
    deliveryChanges(view: string): number {
      return changes.get(view) ?? 0;
    },
    async send(view: string, relay: LinkedRoomRelay): Promise<void> {
      const going = [...postsOf(view)]
        .filter(([, delivery]) => delivery !== "withheld")
        .map(([id]) => id);
      let room: LinkedRoom | null;
      try {
        room = await resolve(view, relay);
      } catch (error) {
        settle(view, going, "not-sent");
        throw error;
      }
      const under = room ?? known.get(view);
      if (!under) return;
      const channel = { shareId: under.roomShareId, channelWireId: under.channelWireId };
      if (room?.access !== "read-write") {
        await relay.client.pushSharedChannel({ ...channel, withhold: true });
        settle(view, going, "withheld");
        return;
      }
      try {
        await relay.client.pushSharedChannel(channel);
      } catch (error) {
        settle(view, going, "not-sent");
        throw error;
      }
      settle(view, going, null);
    },
  };
}
