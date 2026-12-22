import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import { pullLinkedRoom, type LinkedRoom } from "./linkedRoom";
import type { SharedPostState } from "@dohc/workspace-contracts/relay";

/**
 * Where a post this person wrote in a received canvas's Room stands on this
 * device: waiting for its send or for the relay's answer, not sent after one
 * failed, set aside because the Room wasn't taking their posts when dohc
 * tried to send it, or set aside because the server refused it. A sent post
 * has none.
 */
export type RoomPostDelivery = "waiting" | "not-sent" | "withheld" | "refused";

// A post the relay may hold waits, since it's never called not sent.
const DELIVERY: Record<SharedPostState, RoomPostDelivery | null> = {
  sent: null,
  unanswered: "waiting",
  withheld: "withheld",
  refused: "refused",
  unsent: "not-sent",
};

export interface LinkedRoomRelay {
  // The Room as the relay states it now (`resolveLinkedRoom`).
  resolve(): Promise<LinkedRoom | null>;
  client: Pick<EngineRelayWorkspaceClient, "pullSharedChannel" | "pushSharedChannel">;
}

// `unlessPostsWait`: a reaction or an answer, which sends nothing while an
// older post waits to send. `setAsideOnly`: a write the Room refused, which
// sends nothing and sets the posts aside unless the Room takes them.
export type RoomSendOptions = { unlessPostsWait: true } | { setAsideOnly: true };

type Reach = (push: (relay: LinkedRoomRelay) => Promise<void>) => Promise<unknown>;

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
  // The Room each view's latest post was written in, to set posts aside under
  // once it ends.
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

  function settle(view: string, ids: string[], delivery: (id: string) => RoomPostDelivery | null) {
    if (ids.length === 0) return;
    const held = postsOf(view);
    for (const id of ids) {
      const next = delivery(id);
      if (next) held.set(id, next);
      else held.delete(id);
    }
    posts.set(view, held);
    changes.set(view, (changes.get(view) ?? 0) + 1);
    dependencies.changed(view);
  }

  async function push(
    view: string,
    relay: LinkedRoomRelay,
    going: { ids: string[] },
    setAsideOnly: boolean,
  ) {
    const room = await relay.resolve();
    const under = room ?? known.get(view);
    const withhold = room?.access !== "read-write";
    if (!under || (setAsideOnly && !withhold)) return;
    // The posts this push carries: every one saved before it starts.
    going.ids = unsent(view);
    const pushed = await relay.client.pushSharedChannel({
      shareId: under.roomShareId,
      channelWireId: under.channelWireId,
      ...(withhold ? { withhold } : {}),
      posts: going.ids,
    });
    // The engine says where each post it has stands. One it no longer has
    // went before.
    const stands = new Map(pushed.posts?.map((post) => [post.messageId, post.state]));
    settle(view, going.ids, (id) => DELIVERY[stands.get(id) ?? "sent"]);
  }

  // `reach` runs the push while this person's account still reaches the
  // canvas, or returns without it when it no longer does.
  async function sendNow(view: string, reach: Reach, options?: RoomSendOptions) {
    // A reaction or an answer goes alone, or waits with an older post for its
    // Try again.
    if (options && "unlessPostsWait" in options && unsent(view).length > 0) return;
    const going = { ids: unsent(view) };
    let pushed = false;
    try {
      await reach((relay) => {
        pushed = true;
        return push(view, relay, going, options !== undefined && "setAsideOnly" in options);
      });
    } catch (error) {
      settle(view, going.ids, () => "not-sent");
      throw error;
    }
    if (!pushed) settle(view, going.ids, () => "not-sent");
  }

  return {
    async read(view: string, relay: LinkedRoomRelay): Promise<LinkedRoom | null> {
      const room = await relay.resolve();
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
    send(view: string, reach: Reach, options?: RoomSendOptions): Promise<void> {
      const next = (sending.get(view) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => sendNow(view, reach, options));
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
