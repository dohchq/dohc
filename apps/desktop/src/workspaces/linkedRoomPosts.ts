import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import { pullLinkedRoom, type LinkedRoom } from "./linkedRoom";
import {
  SharedChannelPushError,
  type RoomPushMode,
  type SharedPostState,
} from "@dohc/workspace-contracts/relay";

/**
 * Where a post this person wrote in a received canvas's Room stands on this
 * device: waiting for its send, unanswered because a push carried it and no
 * answer said where it stands so the relay may hold it, not sent after a send
 * failed, set aside because the Room wasn't taking their posts when dohc
 * tried to send it, or set aside because the server refused it. A sent post
 * has none.
 */
export type RoomPostDelivery = "waiting" | "unanswered" | "not-sent" | "withheld" | "refused";

// The engine reports on at most this many posts in one push.
const POSTS_PER_PUSH = 1_000;

export interface LinkedRoomRelay {
  // The Room as the relay states it now (`resolveLinkedRoom`).
  resolve(signal?: AbortSignal): Promise<LinkedRoom | null>;
  client: Pick<EngineRelayWorkspaceClient, "pullSharedChannel" | "pushSharedChannel">;
}

/**
 * A received canvas's Room kept in step with the relay. A read only pulls.
 * Only a post, a reaction, an answer, a refused write or Try again pushes, one
 * push at a time for each view, and the engine decides what each one sends:
 * see `RoomPushMode`. While the Room takes this person's posts the engine
 * sends them, and otherwise sets them aside for good. Each post is labelled by
 * where the engine says it stands.
 */
export function createLinkedRoomSync(dependencies: {
  // The view's chat changed: a pull brought posts, or a post's delivery moved.
  changed(viewWorkspaceId: string): void;
  // Runs the push while this person's account still reaches the canvas, or
  // returns without it when it no longer does.
  reach(viewWorkspaceId: string, push: (relay: LinkedRoomRelay) => Promise<void>): Promise<unknown>;
}) {
  const posts = new Map<string, Map<string, RoomPostDelivery>>();
  // The Room each view's latest post was written in, to set posts aside under
  // once it ends.
  const known = new Map<string, LinkedRoom>();
  // How many times where a view's posts stand has changed. No message in the
  // store changes with it, so the view's thread revisions count it instead.
  const changes = new Map<string, number>();
  const sending = new Map<string, Promise<void>>();
  // The Room share each view last read, and how far that read got in its log.
  const reached = new Map<string, { roomShareId: string; since: number }>();
  const postsOf = (view: string) => posts.get(view) ?? new Map<string, RoomPostDelivery>();
  // The posts a push still asks about: waiting, unanswered, or not sent after
  // an earlier try.
  const unsent = (view: string) =>
    [...postsOf(view)]
      .filter(([, delivery]) => delivery !== "withheld" && delivery !== "refused")
      .map(([id]) => id);

  function settle(
    view: string,
    ids: string[],
    delivery: (id: string, now: RoomPostDelivery | undefined) => RoomPostDelivery | null,
  ) {
    if (ids.length === 0) return;
    const labels = postsOf(view);
    let moved = false;
    for (const id of ids) {
      const now = labels.get(id);
      const next = delivery(id, now);
      if (next === (now ?? null)) continue;
      moved = true;
      if (next) labels.set(id, next);
      else labels.delete(id);
    }
    posts.set(view, labels);
    if (!moved) return;
    changes.set(view, (changes.get(view) ?? 0) + 1);
    dependencies.changed(view);
  }

  // Where the engine says a post stands. One it doesn't name isn't sent. Only
  // a send says a post it didn't send is not sent; anything else leaves it to
  // that post's own send. Every post a push carries has a label.
  function label(
    state: SharedPostState | undefined,
    mode: RoomPushMode,
    now: RoomPostDelivery | undefined,
  ): RoomPostDelivery | null {
    switch (state ?? "unsent") {
      case "sent":
        return null;
      case "unanswered":
        return "unanswered";
      case "withheld":
        return "withheld";
      case "refused":
        return "refused";
      case "unsent":
        return mode === "send" ? "not-sent" : (now ?? null);
    }
  }

  async function push(
    view: string,
    relay: LinkedRoomRelay,
    going: { ids: string[]; started: boolean },
    mode: RoomPushMode,
  ) {
    const room = await relay.resolve();
    const under = room ?? known.get(view);
    if (!under) return;
    const withhold = room?.access !== "read-write";
    // The posts this push carries: every one saved before it starts.
    going.ids = unsent(view);
    const states = new Map<string, SharedPostState>();
    // Posts a failed push call carried, with no answer for them.
    const unknown = new Set<string>();
    let failure: { error: unknown } | undefined;
    for (let first = 0; first === 0 || first < going.ids.length; first += POSTS_PER_PUSH) {
      const named = going.ids.slice(first, first + POSTS_PER_PUSH);
      going.started = true;
      try {
        const pushed = await relay.client.pushSharedChannel({
          shareId: under.roomShareId,
          channelWireId: under.channelWireId,
          // Only the first push sends. The rest ask where their posts stand.
          mode: first === 0 ? mode : "setAsideOnly",
          ...(withhold ? { withhold } : {}),
          posts: named,
        });
        for (const post of pushed.posts ?? []) states.set(post.messageId, post.state);
      } catch (error) {
        failure ??= { error };
        if (error instanceof SharedChannelPushError) {
          for (const post of error.posts) states.set(post.messageId, post.state);
        } else {
          for (const id of named) unknown.add(id);
        }
      }
    }
    settle(view, going.ids, (id, now) =>
      states.has(id) || !unknown.has(id) ? label(states.get(id), mode, now) : "unanswered",
    );
    if (failure) throw failure.error;
  }

  // A push that never reached the engine leaves a post the relay may hold
  // unanswered, and says any other it was to carry is not sent.
  function notPushed(view: string, ids: string[]) {
    settle(view, ids, (_id, now) =>
      now === "waiting" || now === "not-sent" ? "not-sent" : (now ?? null),
    );
  }

  async function sendNow(view: string, mode: RoomPushMode) {
    const going = { ids: unsent(view), started: false };
    try {
      await dependencies.reach(view, (relay) => push(view, relay, going, mode));
    } catch (error) {
      if (!going.started) notPushed(view, going.ids);
      throw error;
    }
    if (!going.started) notPushed(view, going.ids);
  }

  return {
    async read(
      view: string,
      relay: LinkedRoomRelay,
      signal?: AbortSignal,
    ): Promise<LinkedRoom | null> {
      const room = await relay.resolve(signal);
      signal?.throwIfAborted();
      if (!room) {
        reached.delete(view);
        return null;
      }
      // The engine keeps each page it applied, even when a later one stops.
      let applied = false;
      try {
        const pulled = await pullLinkedRoom(relay.client, room, signal, () => (applied = true));
        applied ||= pulled.applied > 0;
        reached.set(view, { roomShareId: room.roomShareId, since: pulled.nextCursor });
      } finally {
        if (applied) dependencies.changed(view);
      }
      return room;
    },
    // Waits for news in the Room this view last read, then reads it, unless
    // `signal` ended meanwhile. False when it read nothing, or this view shows
    // no Room. The next wait starts where this one got to.
    async follow(
      view: string,
      wait: (
        roomShareId: string,
        since: number,
        reached: (since: number) => void,
      ) => Promise<boolean>,
      read: (signal: AbortSignal) => Promise<unknown>,
      signal: AbortSignal,
    ): Promise<boolean> {
      const at = reached.get(view);
      if (!at) return false;
      const news = await wait(at.roomShareId, at.since, (since) => (at.since = since));
      if (!news || signal.aborted) return false;
      await read(signal);
      return true;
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
    // Pushes this view's Room in the given mode, after any push already running.
    send(view: string, mode: RoomPushMode): Promise<void> {
      const next = (sending.get(view) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => sendNow(view, mode));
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
