import type { NamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-limits";
import { segment } from "../server/api";
import { ServerError, type LiveSocket, type ServerClient } from "../server/client";
import { openPage, type PageOpen } from "../server/pageOpen";
import {
  frameWindow,
  fromBase64,
  incoming,
  outgoing,
  readFromPage,
  toBase64,
  type Body,
  type FromPage,
  type LiveFacts,
  type ToPage,
} from "./liveBridge";
import type { MarkKey } from "./pageParts";

// A page edited live from the phone. The app opens the page, then its owner connection, and passes protocol frames to
// and from the web view, which runs the provider. The token stays in the server client and the ticket in `connect`.
// A lost connection keeps the provider, so Try again reconnects it with its waiting edits' IDs; a quarantined provider
// never reconnects. A few refusals allow a fresh open when the person asks.

export interface PageLiveState {
  /** `lost`: Try again may work. `ended`: the session ended for good. */
  readonly phase: "opening" | "open" | "lost" | "refused" | "ended";
  /** A server problem or `connection` when lost; the server's or the provider's reason when refused. */
  readonly reason: string | null;
  /** The provider's last report on the current connection; null until it makes one. */
  readonly facts: LiveFacts | null;
  /** The provider's last report said it holds edits the server hasn't applied. Outlives the connection. */
  readonly unsent: boolean;
  /** The page shows the live document, not the text the app read. */
  readonly shown: boolean;
  /** A connected socket closed and the web view has not yet reported its post-disconnect state. */
  readonly confirming?: boolean;
  /** The editor cannot reconnect, even if its final report arrived after the next open began. */
  readonly quarantined?: boolean;
  /** The object identity of the live document opened by `openPage`, once bound. */
  readonly objectId?: string;
  /** The file the server confirmed was paused. Keep retries on it even before the first live connection. */
  readonly pausedObjectId?: string;
}

export interface PageLive {
  state(): PageLiveState;
  subscribe(listener: () => void): () => void;
  /** Opens the page and connects. Call once the web view can take messages. */
  start(): void;
  /** Opens the page again after a lost connection or a retryable refusal. */
  retry(): void;
  /** Gives up an open whose page isn't live yet, as lost for `reason`. */
  giveUp(reason: string): void;
  /** A message the web view posted. */
  receive(message: unknown): void;
  /** Stop typing before a file change. Keep the editor if it cannot confirm a clean stop. */
  stopEditing(): Promise<boolean>;
  /** Closes the socket, stops the page's editing, and ignores every later message. */
  end(): Promise<void>;
}

interface Stream {
  readonly objectId: string;
  readonly toPage: (body: Body<ToPage>) => void;
  readonly check: (message: FromPage) => "next" | "stale" | "broken";
  readonly window: ReturnType<typeof frameWindow>;
  readonly limits: NamedLiveBrowserLimits;
}

const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 8_000;

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new ServerError("cancelled"));
    });
  });

const sameFacts = (a: LiveFacts | null, b: LiveFacts | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.status === b.status &&
    a.reason === b.reason &&
    a.pendingUpdates === b.pendingUpdates &&
    a.unsent === b.unsent);

const sameState = (a: PageLiveState, b: PageLiveState) =>
  a.phase === b.phase &&
  a.reason === b.reason &&
  a.unsent === b.unsent &&
  a.shown === b.shown &&
  a.confirming === b.confirming &&
  a.quarantined === b.quarantined &&
  a.objectId === b.objectId &&
  a.pausedObjectId === b.pausedObjectId &&
  sameFacts(a.facts, b.facts);

export function createPageLive(options: {
  readonly client: ServerClient;
  readonly workspaceId: string;
  /** The signed-in account, which the page's edits name as their author. */
  readonly accountId: string;
  readonly path: string;
  readonly expectedObjectId?: string;
  /** The file shown before the editor first connects, for a manual retry after a pause. */
  readonly readObjectId?: string | null;
  /** Delivers a message to the web view, in order. */
  readonly post: (message: ToPage) => void;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): PageLive {
  const sleep = options.sleep ?? wait;
  const listeners = new Set<() => void>();
  let state: PageLiveState = {
    phase: "opening",
    reason: null,
    facts: null,
    unsent: false,
    shown: false,
  };
  let gen = 0;
  let stopping = false;
  let open: {
    readonly controller: AbortController;
    socket?: LiveSocket;
    /** The socket opened and the page heard `connect`. */
    connected?: boolean;
    timer?: ReturnType<typeof setTimeout>;
  } | null = null;
  // The last connection's messages both ways. They outlive its socket, so the page's reports after a loss arrive, until
  // the next open retires them.
  let stream: Stream | null = null;
  // The connection before Try again. Its late reports can't show Saved, but their unsent text still asks before leaving.
  let retired: Stream | null = null;

  // A report that changes nothing the app shows, as most of typing's do, wakes no listener.
  const set = (next: Partial<PageLiveState>) => {
    const merged = { ...state, ...next };
    if (sameState(state, merged)) return;
    state = merged;
    for (const listener of listeners) listener();
  };

  /** Ends the current open, and tells a connected page so its provider stops taking edits. */
  function close(): Promise<void> {
    if (!open) return Promise.resolve();
    const { controller, timer, socket, connected } = open;
    open = null;
    controller.abort();
    clearTimeout(timer);
    let closed = Promise.resolve();
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      if (socket.readyState !== 3) {
        closed = new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(fallback);
            socket.onclose = socket.onerror = null;
            resolve();
          };
          const fallback = setTimeout(done, 1_000);
          socket.onclose = socket.onerror = done;
        });
      }
      socket.close();
    }
    if (connected) stream?.toPage({ type: "lost" });
    return closed;
  }

  const isSettled = (facts: LiveFacts | null) =>
    facts?.status === "disconnected" || facts?.status === "quarantined";
  // A clean lineage change lets the editor create a fresh provider on the next connect.
  const canReplace = (facts: LiveFacts) => facts.reason === "lineage-replaced" && !facts.unsent;
  const terminalQuarantine = (facts: LiveFacts) =>
    facts.status === "quarantined" && !canReplace(facts);

  function lose(reason: string) {
    if (state.phase === "ended" || state.phase === "refused") return;
    const confirming =
      !isSettled(state.facts) && (Boolean(open?.connected) || Boolean(state.confirming));
    void close();
    set({ phase: "lost", reason, confirming });
  }

  function refuse(reason: string, pausedObjectId = state.pausedObjectId) {
    const confirming =
      Boolean(state.confirming) || (Boolean(open?.connected) && !isSettled(state.facts));
    void close();
    set({ phase: "refused", reason, confirming, pausedObjectId });
  }

  async function begin() {
    if (stopping) return;
    void close();
    const held = { controller: new AbortController() };
    open = held;
    // The last connection's reports say nothing of this one.
    retired = stream ?? retired;
    stream = null;
    set({ phase: "opening", reason: null, facts: null });
    const current = () => open === held;
    const expectedObjectId = options.expectedObjectId ?? state.pausedObjectId;
    const expected = expectedObjectId ?? state.objectId;
    let delay = FIRST_RETRY_MS;
    try {
      while (true) {
        const answer = await openPage(
          options.client,
          options.workspaceId,
          options.path,
          held.controller.signal,
          expectedObjectId,
        );
        if (!current()) return;
        if (answer.status === "refused") {
          if (answer.reason === "paused") {
            // A different file may have taken this path. Older relays don't identify the paused file.
            if (!answer.objectId || answer.objectId !== (expected ?? options.readObjectId))
              return refuse("document-unavailable");
            return refuse("paused", answer.objectId);
          }
          return refuse(answer.reason);
        }
        if (answer.status === "ready") {
          if (expected !== undefined && answer.objectId !== expected) return refuse("missing");
          return connect(answer);
        }
        await sleep(delay, held.controller.signal);
        if (!current()) return;
        delay = Math.min(LONGEST_RETRY_MS, delay * 2);
      }
    } catch (error) {
      if (!current()) return;
      lose(error instanceof ServerError ? error.problem : "invalid");
    }
  }

  function connect(answer: Extract<PageOpen, { status: "ready" }>) {
    const held = open!;
    const socketPath = `/sync/workspaces/${segment(options.workspaceId)}/live/owner?objectId=${encodeURIComponent(answer.objectId)}&lineageClaimId=${encodeURIComponent(answer.lineageClaimId)}`;
    const socket = options.client.liveSocket(socketPath, [
      "dohc-live-v1",
      `dohc-live-ticket.${answer.ticket}`,
    ]);
    held.socket = socket;
    socket.binaryType = "arraybuffer";
    const frames = answer.limits.provider.frames;
    const next = {
      objectId: answer.objectId,
      toPage: outgoing<ToPage>(++gen, options.post),
      check: incoming(gen),
      window: frameWindow(frames.maxQueuedFrames, frames.maxQueuedBytes),
      limits: answer.limits,
    };
    held.timer = setTimeout(() => lose("connection"), answer.limits.connectTimeoutMs);
    socket.onopen = () => {
      if (open !== held) return;
      clearTimeout(held.timer);
      if (socket.protocol !== "dohc-live-v1") return refuse("invalid-socket-protocol");
      stream = next;
      held.connected = true;
      // A new socket says nothing about the edits the provider kept across the drop.
      set({ phase: "open", reason: null });
      next.toPage({
        type: "connect",
        limits: answer.limits,
        workspaceId: options.workspaceId,
        objectId: answer.objectId,
        accountId: options.accountId,
      });
    };
    socket.onmessage = (event) => {
      if (open !== held) return;
      if (stream !== next || !(event.data instanceof ArrayBuffer))
        return refuse("invalid-socket-message");
      // The page takes frames as fast as the provider grants credit, so a full window is a broken stream.
      if (!next.window.add(event.data.byteLength)) return lose("bridge-full");
      next.toPage({ type: "frame", data: toBase64(new Uint8Array(event.data)) });
    };
    socket.onclose = socket.onerror = () => {
      if (open === held) lose("connection");
    };
  }

  function receive(raw: unknown) {
    const message = readFromPage(raw);
    if (!message || state.phase === "ended") return;
    const held = stream;
    const order = held?.check(message) ?? "stale";
    if (order === "stale") {
      if (retired?.check(message) === "next" && message.type === "state") {
        // Only until the next connect can the old provider settle the pending check.
        if (!held && isSettled(message.facts))
          set({
            unsent: message.facts.unsent,
            confirming: false,
            quarantined: terminalQuarantine(message.facts),
          });
        else if (message.facts.unsent) set({ unsent: true });
      }
      return;
    }
    if (order === "broken" || !held) return lose("bridge-order");
    const socket = open?.socket;
    switch (message.type) {
      case "frame": {
        // A frame the provider sent before it heard of the loss has nowhere to go.
        if (state.phase !== "open" || socket?.readyState !== 1) return;
        let bytes: Uint8Array<ArrayBuffer>;
        try {
          bytes = fromBase64(message.data);
        } catch {
          return lose("bridge-order");
        }
        if (bytes.length > held.limits.provider.frames.receive.maxFrameBytes)
          return lose("bridge-order");
        socket.send(bytes.buffer);
        held.toPage({ type: "sent" });
        return;
      }
      case "took":
        if (!held.window.release()) lose("bridge-order");
        return;
      case "close":
        // Only the open connection's: a late one must not end the open Try again started.
        // The provider can post close before its final state.
        if (state.phase === "open") lose("connection");
        return;
      case "state": {
        retired = null;
        const facts = message.facts;
        const settled = isSettled(facts);
        set({
          facts,
          unsent: facts.unsent,
          quarantined: terminalQuarantine(facts),
          shown: state.shown || facts.status === "live",
          ...(settled || state.phase === "open" ? { confirming: false } : {}),
          ...(facts.status === "live" ? { objectId: held.objectId } : {}),
        });
        if (facts.status !== "quarantined") return;
        if (canReplace(facts) && state.phase === "lost") void begin();
        else refuse(facts.reason ?? "quarantined");
      }
    }
  }

  // A keystroke can already be in the editor while its first dirty report is
  // still crossing the bridge. Leave the stream mounted for the provider's
  // final report and any draft it posts before that report.
  async function stopEditing() {
    if (stopping || state.phase === "ended" || holdsForMutation(state)) return false;
    stopping = true;
    if (open?.connected) set({ phase: "lost", reason: "connection", confirming: true });
    const closed = close();
    if (state.confirming) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          listeners.delete(check);
          resolve();
        };
        const check = () => {
          if (!state.confirming) done();
        };
        const timer = setTimeout(done, 2_000);
        listeners.add(check);
      });
    }
    await closed;
    // No retry, including a manual one, may start between this check and end().
    const clean = () => state.phase !== "ended" && !holdsForMutation(state);
    if (clean()) return true;
    stopping = false;
    return false;
  }

  return {
    state: () => state,
    stopEditing,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start() {
      if (gen === 0 && state.phase === "opening") void begin();
    },
    retry() {
      if (state.phase === "lost" || canRetryRefusal(state)) void begin();
    },
    giveUp(reason) {
      const { phase, facts } = state;
      if (phase === "opening" || (phase === "open" && facts?.status !== "live")) lose(reason);
    },
    receive,
    end() {
      const closed = close();
      stream = retired = null;
      if (state.phase !== "ended") set({ phase: "ended", confirming: false });
      return closed;
    },
  };
}

// On a paused page, Try again checks whether the owner resumed editing elsewhere.
// Keep unconfirmed edits available to copy instead of reconnecting them.
export function canRetryRefusal(state: PageLiveState) {
  if (state.phase !== "refused") return false;
  if (state.reason === "live_host_full") return true;
  return state.reason === "paused" && !holdsForMutation(state) && !state.quarantined;
}

/**
 * The header's mark for a live page. Saved needs the current connection's provider live with no waiting update: each
 * local update leaves the provider only on the server's ACK that its host applied it.
 */
export function liveMark(state: PageLiveState): MarkKey {
  const facts = state.facts;
  switch (state.phase) {
    case "opening":
    case "open":
      if (facts?.status === "live") return facts.pendingUpdates > 0 ? "saving" : "saved";
      return state.unsent ? "saving" : "opening";
    case "lost":
      // The server answered the open, but not with the page; any other loss is the connection's.
      return ["server-busy", "refused", "invalid", "not-found"].includes(state.reason ?? "")
        ? "readOnlyRefused"
        : "readOnlyOffline";
    case "refused":
      if (state.reason === "capacity-refused") return "readOnlyFull";
      if (state.unsent) return "readOnlySetAside";
      if (state.reason === "paused")
        return state.quarantined ? "readOnlyPausedReopen" : "readOnlyPaused";
      return state.reason === "live-document-without-lineage"
        ? "readOnlyNeedsComputer"
        : state.reason === "live-seed-fidelity-refused"
          ? "readOnlyLossy"
          : state.reason === "live-document-too-large"
            ? "tooLarge"
            : state.reason === "live_host_full"
              ? "readOnlyServerFull"
              : state.reason === "authority-refused"
                ? "readOnlyEnded"
                : "readOnlyRefused";
    case "ended":
      return "readOnlyPhone";
  }
}

/** Whether leaving the page would lose text the server hasn't applied. */
export const holdsUnsent = (state: PageLiveState) => state.phase !== "ended" && state.unsent;

/** A disconnected editor can still be about to report unsent typing. */
export const holdsForMutation = (state: PageLiveState) =>
  holdsUnsent(state) || (state.phase !== "ended" && Boolean(state.confirming));

/**
 * Whether a live page must stay mounted across a same-workspace store reopen: while edits are unsent, while the
 * socket is open, or after a close until the web view confirms whether any edits remain unsent.
 */
export const holdsMount = (state: PageLiveState) =>
  state.phase !== "ended" && (state.unsent || state.phase === "open" || Boolean(state.confirming));

/**
 * Whether the web view must stay: it shows the live document, or may yet. Text the app reads later never replaces it.
 */
export const holdsPage = (state: PageLiveState) =>
  state.phase !== "ended" && (state.phase !== "refused" || state.shown || state.unsent);

/** What one sign-in and workspace hold open, which the account ends with its apps (appTeardown). */
export interface WorkspaceScope {
  readonly signIn: object;
  readonly workspaceId: string;
}
export function createScopedEnds() {
  const open = new Map<{ end(): void }, WorkspaceScope>();
  return {
    /** Holds `held` until the returned removal: a page screen with or without a session yet, or a store. */
    add(scope: WorkspaceScope, held: { end(): void }) {
      open.set(held, scope);
      return () => void open.delete(held);
    },
    end(match: (scope: WorkspaceScope) => boolean = () => true) {
      for (const [held, scope] of [...open]) if (match(scope)) held.end();
    },
  };
}
export type ScopedEnds = ReturnType<typeof createScopedEnds>;
