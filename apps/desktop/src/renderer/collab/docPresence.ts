import { bytesToBase64, base64ToBytes } from "../base64";
import type * as Y from "yjs";

import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
  modifyAwarenessUpdate,
} from "y-protocols/awareness";
import {
  createPresenceChannel,
  type PresenceChannel,
  type PresencePeer,
  type PresenceTransport,
  resolvePeerDisplayName,
} from "./presenceChannel";

type AwarenessChanges = {
  added: number[];
  updated: number[];
  removed: number[];
};

class SnapshotAwareness extends Awareness {
  private pending: AwarenessChanges | null = null;

  override emit(...args: Parameters<Awareness["emit"]>): void {
    if (args[0] === "change" && args[1][1] === "local") return;
    if (this.pending && args[0] === "change" && args[1][1] === "presence-remote") {
      const changes = args[1][0] as AwarenessChanges;
      this.pending.added.push(...changes.added);
      this.pending.updated.push(...changes.updated);
      this.pending.removed.push(...changes.removed);
      return;
    }
    super.emit(...args);
  }

  batchRemoteChanges(apply: () => void): void {
    this.pending = { added: [], updated: [], removed: [] };
    try {
      apply();
    } finally {
      const changes = this.pending;
      this.pending = null;
      const added = new Set(changes.added);
      const removed = new Set(changes.removed);
      const updated = [...new Set(changes.updated)].filter(
        (id) => !added.has(id) && !removed.has(id),
      );
      if (added.size || updated.length || removed.size) {
        this.emit("change", [
          { added: [...added], updated, removed: [...removed] },
          "presence-remote",
        ]);
      }
    }
  }
}

// Doc co-presence: bind a Yjs Awareness to the engine mirror doc and
// bridge it over the same ephemeral relay transport as chat presence, keyed by
// the doc's object rather than a channel. The awareness state is never
// journaled — it rides the ephemeral transport and drops on disconnect/TTL,
// exactly like chat presence.

export const docPresenceTopic = (value: {
  workspaceId: string;
  versionId: string;
  objectId: string;
}) => "doc:" + JSON.stringify([value.workspaceId, value.versionId, value.objectId]);

export interface DocPresenceUser {
  name: string;
}

// Each publish carries the encoded Yjs awareness update plus the numeric Yjs
// clientID (`yc`), so the receiver can apply the update and reconcile removals
// (drop the awareness state of a peer that is no longer in the snapshot).
interface DocPresenceState {
  yc: number;
  update: string; // base64 of encodeAwarenessUpdate for this client
}

export interface DocPresenceBinding {
  readonly awareness: Awareness;
  // Resolves once the channel's leave reached the transport, so a rebinding
  // with the same topic and client id can wait it out instead of racing it.
  destroy(): Promise<void>;
}

interface DocPresenceOptions {
  doc: Y.Doc;
  transport: PresenceTransport;
  topic: string;
  clientId: string;
  user: DocPresenceUser;
  onPeers: (peers: PresencePeer[]) => void;
  awareness?: SnapshotAwareness;
  throttleMs?: number;
}

// The relay admits cursor ends that name no type, name or item, which Yjs cannot decode.
function cursorDecodes(cursor: unknown): boolean {
  if (cursor === null || cursor === undefined) return true;
  const ends = cursor as { anchor?: unknown; head?: unknown };
  return [ends.anchor, ends.head].every((end) => {
    const at = (end ?? {}) as { type?: unknown; tname?: unknown; item?: unknown };
    return [at.type, at.tname, at.item].some((part) => part != null);
  });
}

// y-protocols' applyAwarenessUpdate trusts whatever clientIDs are embedded in
// the update — it does not validate ownership, so a hostile co-editor could
// craft an update that overwrites another peer's awareness entry (or ours).
// Walk the update's wire format (varUint count, then per entry: varUint
// clientID, varUint clock, varString state) and return its one entry, so the
// caller can reject updates that touch any slot but the claimed one.
// Returns null for anything malformed or holding more than one entry.
function awarenessUpdateEntry(update: Uint8Array): { id: number; clock: number } | null {
  let pos = 0;
  const readVarUint = (): number => {
    let value = 0;
    let multiplier = 1;
    for (;;) {
      if (pos >= update.length) throw new Error("truncated awareness update");
      const byte = update[pos]!;
      pos += 1;
      value += (byte & 0x7f) * multiplier;
      if (byte < 0x80) return value;
      multiplier *= 0x80;
    }
  };
  try {
    if (readVarUint() !== 1) return null;
    const id = readVarUint();
    const clock = readVarUint();
    const stateLength = readVarUint();
    return pos + stateLength === update.length ? { id, clock } : null;
  } catch {
    return null;
  }
}

// Bind doc co-presence. Returns the Awareness (for carets) and a destroy hook.
export function bindDocPresence(options: DocPresenceOptions): DocPresenceBinding {
  const awareness = options.awareness ?? new SnapshotAwareness(options.doc);
  awareness.setLocalStateField("user", options.user);

  // Encode only cursor/drawing fields. Local presentation stays on this device.
  const cleanLocalState = (): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(awareness.getLocalState() ?? {}).filter(([key]) =>
        ["cursor", "pointer", "button", "selectedElementIds"].includes(key),
      ),
    );
  const encodedLocalState = (): string => {
    return bytesToBase64(
      encodeAwarenessUpdate(
        awareness,
        [awareness.clientID],
        new Map([[awareness.clientID, cleanLocalState()]]),
      ),
    );
  };
  const localState = (): DocPresenceState => ({
    yc: awareness.clientID,
    update: encodedLocalState(),
  });

  // Yjs clientIDs of remote peers we've applied, so we can prune the ones that
  // leave (their presence entry disappears from the snapshot).
  const remoteClients = new Set<number>();
  // Bind each Yjs clientID to the relay-issued session token that first
  // claimed it. Awareness itself never
  // validates clientID ownership, so without this one authenticated peer
  // could publish updates that spoof/overwrite another peer's slot.
  const ycOwners = new Map<number, string>();

  const onPeers = (peers: PresencePeer[]): void => {
    awareness.batchRemoteChanges(() => {
      const present = new Set<number>();
      for (const peer of peers) {
        if (peer.isSelf) continue;
        const state = peer.state as DocPresenceState | null;
        if (!state || typeof state.yc !== "number" || typeof state.update !== "string") continue;
        // No remote peer may ever claim our Yjs clientID: applying such an
        // update would overwrite (or clock-poison) the local awareness entry.
        if (state.yc === awareness.clientID) continue;
        // First authenticated claimant wins the slot; a different peer relaying
        // updates for someone else's clientID is dropped.
        const ownerKey = peer.sessionToken;
        const owner = ycOwners.get(state.yc);
        if (owner !== undefined && owner !== ownerKey) continue;
        try {
          const update = base64ToBytes(state.update);
          // The update must touch exactly the claimed slot — an update smuggling
          // another clientID (another peer's, or ours) is rejected wholesale.
          const entry = awarenessUpdateEntry(update);
          if (!entry || entry.id !== state.yc) continue;
          const user = {
            name: resolvePeerDisplayName(peer),
            sessionToken: peer.sessionToken,
            paletteSlot: peer.paletteSlot,
          };
          // Relay snapshots keep stationary peers alive without clock bumps, so
          // restore a locally timed-out live slot and refresh its awareness timestamp.
          if (remoteClients.has(state.yc) && !awareness.getStates().has(state.yc)) {
            awareness.meta.delete(state.yc);
          }
          applyAwarenessUpdate(
            awareness,
            modifyAwarenessUpdate(update, (state) =>
              state === null
                ? null
                : { ...state, ...(cursorDecodes(state.cursor) ? {} : { cursor: null }), user },
            ),
            "presence-remote",
          );
          const meta = awareness.meta.get(state.yc);
          if (meta && awareness.getStates().has(state.yc)) meta.lastUpdated = Date.now();
          // Yjs ignores a frame at the clock it holds, but the relay's name and colour can change.
          const remote = awareness.getStates().get(state.yc);
          if (
            remote &&
            awareness.meta.get(state.yc)?.clock === entry.clock &&
            (remote.user?.name !== user.name ||
              remote.user?.sessionToken !== user.sessionToken ||
              remote.user?.paletteSlot !== user.paletteSlot)
          ) {
            remote.user = user;
            awareness.emit("change", [
              { added: [], updated: [state.yc], removed: [] },
              "presence-remote",
            ]);
          }
        } catch {
          // A malformed peer update never breaks local editing.
          continue;
        }
        ycOwners.set(state.yc, ownerKey);
        present.add(state.yc);
        remoteClients.add(state.yc);
      }
      const departed = [...remoteClients].filter((id) => !present.has(id));
      if (departed.length > 0) {
        removeAwarenessStates(awareness, departed, "presence-remote");
        for (const id of departed) {
          remoteClients.delete(id);
          ycOwners.delete(id);
        }
      }
    });
    // Faces include every admitted peer, even when their grant has no caret authority.
    const others = peers.filter((peer) => !peer.isSelf);
    const wasAlone = alone;
    alone = others.length === 0;
    if (wasAlone && !alone) flushLocalState();
    options.onPeers(others);
  };

  // While nobody else is here, only the channel's own check-ins go out.
  let alone = true;
  let lastPublishedClean = JSON.stringify(cleanLocalState());
  let channel: PresenceChannel | null = createPresenceChannel({
    transport: options.transport,
    topic: options.topic,
    clientId: options.clientId,
    initialState: localState(),
    onPeers,
  });

  const throttleMs = options.throttleMs ?? 100;
  let lastPublishAt = Number.NEGATIVE_INFINITY;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearThrottle = (): void => {
    if (throttleTimer !== null) clearTimeout(throttleTimer);
    throttleTimer = null;
  };
  const flushLocalState = (): void => {
    clearThrottle();
    const serialized = JSON.stringify(cleanLocalState());
    if (!channel || alone || serialized === lastPublishedClean) return;
    lastPublishedClean = serialized;
    lastPublishAt = Date.now();
    channel.setState(localState());
  };

  // Re-publish when the local awareness state changes (cursor move, etc.), so
  // peers track this client's caret without waiting for the heartbeat.
  const onLocalChange = (_changes: unknown, origin: unknown): void => {
    if (origin === "presence-remote" || !channel) return;
    const elapsed = Date.now() - lastPublishAt;
    if (throttleMs <= 0 || elapsed >= throttleMs) flushLocalState();
    else if (throttleTimer === null && JSON.stringify(cleanLocalState()) !== lastPublishedClean) {
      throttleTimer = setTimeout(flushLocalState, throttleMs - elapsed);
    }
  };
  awareness.on("update", onLocalChange);

  return {
    awareness,
    destroy() {
      awareness.off("update", onLocalChange);
      clearThrottle();
      const stopped = channel?.stop() ?? Promise.resolve();
      channel = null;
      if (options.awareness) {
        // y-protocols ignores an update at a clock it already holds, so the next
        // binding reapplies a stationary peer only once its meta is gone.
        removeAwarenessStates(awareness, [...remoteClients], "presence-remote");
        for (const id of awareness.meta.keys()) {
          if (id !== awareness.clientID) awareness.meta.delete(id);
        }
      } else {
        removeAwarenessStates(awareness, [awareness.clientID], "presence-local");
        awareness.destroy();
      }
      return stopped.catch(() => undefined);
    },
  };
}

const noteAwarenesses = new WeakMap<Y.Doc, SnapshotAwareness>();
const cursorPanes = new WeakMap<Awareness, Awareness>();

function noteAwareness(doc: Y.Doc): SnapshotAwareness {
  let awareness = noteAwarenesses.get(doc);
  if (!awareness) {
    awareness = new SnapshotAwareness(doc);
    noteAwarenesses.set(doc, awareness);
  }
  return awareness;
}

// One editor pane's view of its note's awareness. y-tiptap clears the shared
// cursor from any unfocused or closing view, and CollaborationCaret writes a
// blank `user` on mount, so a pane writes only the cursor, and clears it only
// while it is the pane that set it. Its own state never draws as a caret.
export function notePaneAwareness(doc: Y.Doc): Awareness {
  const shared = noteAwareness(doc);
  const pane = Object.create(shared) as Awareness;
  pane.setLocalStateField = (field: string, value: unknown) => {
    if (field !== "cursor") return;
    if (value !== null) cursorPanes.set(shared, pane);
    else if (cursorPanes.get(shared) === pane) cursorPanes.delete(shared);
    else return;
    shared.setLocalStateField(field, value);
  };
  pane.getStates = () => {
    const states = new Map(shared.getStates());
    states.delete(shared.clientID);
    return states;
  };
  return pane;
}

interface NoteSession {
  binding: DocPresenceBinding;
  listeners: Set<(peers: PresencePeer[]) => void>;
  peers: PresencePeer[];
}
const noteSessions = new WeakMap<Y.Doc, NoteSession>();

export function joinNotePresence(
  doc: Y.Doc,
  options: Pick<DocPresenceOptions, "transport" | "topic" | "clientId" | "user">,
  onPeers: (peers: PresencePeer[]) => void,
): () => void {
  const listener = (peers: PresencePeer[]) => onPeers(peers);
  let session = noteSessions.get(doc);
  if (session) {
    listener(session.peers);
  } else {
    const awareness = noteAwareness(doc);
    const listeners = new Set<(peers: PresencePeer[]) => void>();
    const created: NoteSession = {
      listeners,
      peers: [],
      binding: bindDocPresence({
        ...options,
        doc,
        awareness,
        clientId: `${options.clientId}#${awareness.clientID}`,
        onPeers: (peers) => {
          created.peers = peers;
          for (const each of listeners) each(peers);
        },
      }),
    };
    session = created;
    noteSessions.set(doc, session);
  }
  const joined = session;
  joined.listeners.add(listener);
  return () => {
    if (!joined.listeners.delete(listener) || joined.listeners.size > 0) return;
    noteSessions.delete(doc);
    void joined.binding.destroy();
  };
}
