import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import { pullLinkedRoom, type LinkedRoom } from "./linkedRoom";

/**
 * Where a post this person wrote in a received canvas's Room stands on this
 * device: waiting for its send, not sent after one failed, set aside because
 * the Room was read-only for them when they sent again, or set aside because
 * the server refused it. A sent post has none.
 */
export type RoomPostDelivery = "waiting" | "not-sent" | "withheld" | "refused";

export interface LinkedRoomRelay {
  // The Room as the relay states it now (`resolveLinkedRoom`).
  resolve(): Promise<LinkedRoom | null>;
  client: Pick<EngineRelayWorkspaceClient, "pullSharedChannel" | "pushSharedChannel">;
}

/**
 * A received canvas's Room kept in step with the relay. A read only pulls.
 * Only a post or Try again sends, one send at a time for each view: while the
 * Room takes this person's posts it pushes them, and otherwise sets them aside
 * for good. Any failure leaves them not sent.
 */
export function createLinkedRoomSync(dependencies: {
  // The view's chat changed: a pull brought posts, or a post's delivery moved.
  changed(viewWorkspaceId: string): void;
}) {
  const posts = new Map<string, Map<string, RoomPostDelivery>>();
  // The Room each view last confirmed, to set posts aside under once it ends.
  const known = new Map<string, LinkedRoom>();
  // How many times where a view's posts stand has changed. No message in the
  // store changes with it, so the view's thread revisions count it instead.
  const changes = new Map<string, number>();
  const sending = new Map<string, Promise<void>>();
  const postsOf = (view: string) => posts.get(view) ?? new Map<string, RoomPostDelivery>();
  // The posts a send still owes: waiting, or not sent after an earlier try.
  const unsent = (view: string) =>
    [...postsOf(view)]
      .filter(([, delivery]) => delivery === "waiting" || delivery === "not-sent")
      .map(([id]) => id);

  async function resolve(view: string, relay: LinkedRoomRelay) {
    const room = await relay.resolve();
    if (room) known.set(view, room);
    return room;
  }
  function settle(view: string, ids: string[], delivery: (id: string) => RoomPostDelivery | null) {
    const held = postsOf(view);
    for (const id of ids) {
      const next = delivery(id);
      if (next) held.set(id, next);
      else held.delete(id);
    }
    posts.set(view, held);
    if (ids.length === 0) return;
    changes.set(view, (changes.get(view) ?? 0) + 1);
    dependencies.changed(view);
  }

  async function sendNow(view: string, relay: LinkedRoomRelay) {
    let going = unsent(view);
    try {
      const room = await resolve(view, relay);
      const under = room ?? known.get(view);
      if (!under) return;
      const withhold = room?.access !== "read-write";
      // The posts this push carries: every one saved before it starts.
      going = unsent(view);
      const pushed = await relay.client.pushSharedChannel({
        shareId: under.roomShareId,
        channelWireId: under.channelWireId,
        ...(withhold ? { withhold } : {}),
      });
      const setAside = new Set(pushed.setAsideMessageIds);
      const held = postsOf(view);
      const settled = [...new Set([...going, ...[...setAside].filter((id) => held.has(id))])];
      settle(view, settled, (id) =>
        setAside.has(id) ? (withhold ? "withheld" : "refused") : null,
      );
    } catch (error) {
      settle(view, going, () => "not-sent");
      throw error;
    }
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
      settle(view, [messageId], () => "waiting");
    },
    delivery(view: string, messageId: string): RoomPostDelivery | undefined {
      return posts.get(view)?.get(messageId);
    },
    deliveryChanges(view: string): number {
      return changes.get(view) ?? 0;
    },
    send(view: string, relay: LinkedRoomRelay): Promise<void> {
      const next = (sending.get(view) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => sendNow(view, relay));
      sending.set(view, next);
      void next
        .finally(() => {
          if (sending.get(view) === next) sending.delete(view);
        })
        .catch(() => undefined);
      return next;
    },
  };
}
