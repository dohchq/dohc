import type { AccountState, SignIn } from "../server/account";

// Text and links another app shared, in memory until the person adds them (QuickCaptureSheet.tsx). The phone's native
// side keeps the only list (modules/capture-shortcut/android/.../SharedTextModule.kt). A share belongs to the sign-in it
// arrived in and goes when that ends, so no other account can be offered it. One that arrives signed out waits for the
// next sign-in, which must choose where it goes.

export interface SharedItem {
  readonly id: number;
  readonly text: string;
  readonly title: string;
  /** It arrived signed out, so no home is assumed for it. */
  readonly unclaimed: boolean;
}

/** The native list, as SharedTextModule.kt keeps it. */
export interface NativeShares {
  follow(session: number): readonly SharedItem[];
  remove(id: number): void;
  addListener(event: "onShared", listener: () => void): { remove(): void };
}

export interface SharedTextStore {
  /** The oldest share to offer, or null, as while signed out. */
  next(): SharedItem | null;
  subscribe(listener: () => void): () => void;
  /** The share by its ID, or null when it has gone or belongs to a sign-in that ended. */
  get(id: number): SharedItem | null;
  /** Drops a share once a form holds it. */
  remove(id: number): void;
  follow(account: {
    state(): AccountState;
    subscribe(listener: () => void): () => void;
  }): () => void;
}

export function createSharedText(native: NativeShares | null): SharedTextStore {
  let sessions = 0;
  let session = 0;
  let signIn: SignIn | null = null;
  let items: readonly SharedItem[] = [];
  const listeners = new Set<() => void>();
  const set = (next: readonly SharedItem[]) => {
    items = next;
    for (const listener of listeners) listener();
  };
  return {
    next: () => (signIn ? (items[0] ?? null) : null),
    subscribe: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    get: (id) => (signIn ? (items.find((item) => item.id === id) ?? null) : null),
    remove(id) {
      native?.remove(id);
      set(items.filter((item) => item.id !== id));
    },
    follow(account) {
      if (!native) return () => undefined;
      const sync = () => {
        const state = account.state();
        // At launch the saved sign-in is still being read, so whose a share is isn't known yet.
        if (state.status === "loading" || state.status === "unreadable") return;
        const now = state.status === "signed-in" ? state.signIn : null;
        if (now !== signIn) session = now ? ++sessions : 0;
        signIn = now;
        set(native.follow(session));
      };
      const shared = native.addListener("onShared", sync);
      const stop = account.subscribe(sync);
      sync();
      return () => {
        stop();
        shared.remove();
      };
    },
  };
}
