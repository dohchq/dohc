import type { ToPage } from "./liveBridge";
import type { PageLive } from "./pageLive";

// A page's web view and the live session that belongs to it. A session opens for the mounted web view as soon as the
// page asks, so the page's open and socket handshake overlap the web view's load, and posts only to it. Its messages
// wait, in order, until that web view has drawn. `end`, from the account's teardown, works before any session exists:
// the page stays read-only from then on.

interface PageHostState {
  /** The mounted web view, as its key. */
  readonly mount: number;
  /** The mounted web view has drawn its text. */
  readonly painted: boolean;
  readonly live: PageLive | null;
  /** Ended from outside: the page stays read-only. */
  readonly stopped: boolean;
}

export interface HeldPageMount {
  readonly signIn: object;
  readonly workspaceId: string;
  readonly path: string;
  readonly instance: number;
}

export function pageMountKey(
  held: HeldPageMount | null,
  current: { signIn: object | null; workspaceId: string | null; instance: number; path: string },
  holding: boolean,
) {
  if (
    holding &&
    held &&
    held.signIn === current.signIn &&
    held.workspaceId === current.workspaceId &&
    held.path === current.path
  )
    return { key: `${held.instance}:${current.path}`, held };
  const next =
    current.signIn && current.workspaceId !== null
      ? {
          signIn: current.signIn,
          workspaceId: current.workspaceId,
          path: current.path,
          instance: current.instance,
        }
      : null;
  return { key: `${current.instance}:${current.path}`, held: next };
}

export function createPageHost(options: {
  /** Delivers a script to the mounted web view. */
  readonly inject: (script: string) => void;
}) {
  const listeners = new Set<() => void>();
  let state: PageHostState = { mount: 0, painted: false, live: null, stopped: false };
  // The session's messages to the mounted web view before it has drawn.
  let queued: ToPage[] = [];
  const set = (next: Partial<PageHostState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const inject = (message: ToPage) =>
    options.inject(`window.__dohcLive?.(${JSON.stringify(message)}); true;`);

  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** The web view mounted as `mount` has drawn. A late report from an earlier one changes nothing. */
    painted(mount: number) {
      if (mount !== state.mount || state.painted) return;
      set({ painted: true });
      const live = state.live;
      // A listener may have replaced the web view or ended the session; then nothing more reaches this one.
      while (queued.length > 0 && state.mount === mount && state.live === live && state.painted)
        inject(queued.shift()!);
    },
    /** The mounted web view failed, left the screen, or is replaced. The next one is a new mount. */
    gone(): Promise<void> {
      const closed = state.live?.end() ?? Promise.resolve();
      queued = [];
      set({ mount: state.mount + 1, painted: false, live: null });
      return closed;
    },
    /** Ends the session, if any, and replaces the web view with a read-only one that opens none. */
    end() {
      if (state.stopped) return;
      void state.live?.end();
      queued = [];
      set({ mount: state.mount + 1, painted: false, live: null, stopped: true });
    },
    /** Opens the mounted web view's session, before it has drawn if need be. */
    open(make: (post: (message: ToPage) => void) => PageLive) {
      if (state.live || state.stopped) return;
      const mount = state.mount;
      const live = make((message) => {
        if (state.mount !== mount || state.live !== live) return;
        if (state.painted && queued.length === 0) inject(message);
        else queued.push(message);
      });
      set({ live });
      live.start();
    },
  };
}
