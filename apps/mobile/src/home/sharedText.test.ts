import { expect, it } from "vitest";
import type { AccountState, SignIn } from "../server/account";
import { createSharedText, type SharedItem } from "./sharedText";

const signedIn = (userId: string): AccountState => ({
  status: "signed-in",
  signIn: { origin: "https://dohc.example.com", userId } as SignIn,
});
const signedOut: AccountState = {
  status: "signed-out",
  origin: null,
  ended: true,
  forgetFailed: false,
  pendingSignOut: null,
};

/** The list SharedTextModule.kt keeps, whose event reaches JavaScript only when the test delivers it. */
function nativeShares() {
  let session: number | null = null;
  let waiting: { id: string; text: string; session: number | null }[] = [];
  let ids = 0;
  const heard = new Set<() => void>();
  return {
    follow(next: number): readonly SharedItem[] {
      if (session !== null && session !== 0 && session !== next) waiting = [];
      waiting = waiting.map((share) => ({ ...share, session: share.session ?? next }));
      session = next;
      return waiting.map(({ id, text, session: arrived }) => ({
        id,
        text,
        title: "",
        unclaimed: arrived === 0,
      }));
    },
    remove(id: string) {
      waiting = waiting.filter((share) => share.id !== id);
    },
    addListener: (_: "onShared", listener: () => void) => (
      heard.add(listener),
      { remove: () => void heard.delete(listener) }
    ),
    arrive: (text: string) => void waiting.push({ id: String(++ids), text, session }),
    deliver: () => heard.forEach((listener) => listener()),
    waiting: () => waiting.map((share) => share.text),
  };
}

function setUp(state: AccountState) {
  const native = nativeShares();
  const followers = new Set<() => void>();
  const store = createSharedText(native);
  const become = (next: AccountState) => {
    state = next;
    for (const listener of followers) listener();
  };
  const follow = () =>
    store.follow({
      state: () => state,
      subscribe: (listener) => (followers.add(listener), () => followers.delete(listener)),
    });
  const share = (text: string) => {
    native.arrive(text);
    native.deliver();
  };
  return { native, store, share, become, follow };
}

it("never offers a share to an account other than the one it arrived in", () => {
  const { store, share, become, follow } = setUp(signedIn("ana"));
  follow();
  share("Ana's link");
  expect(store.next()).toMatchObject({ text: "Ana's link", unclaimed: false });
  become(signedOut);
  expect(store.next()).toBeNull();
  become(signedIn("ben"));
  expect(store.next()).toBeNull();
  share("Ben's link");
  become(signedIn("cat"));
  expect(store.next()).toBeNull();
});

it.each([
  ["Sign out or a 401", [signedOut, signedIn("ben")]],
  ["another sign-in", [signedIn("ben")]],
])("drops a share whose event is still on its way at %s", (_, states) => {
  const { native, store, become, follow } = setUp(signedIn("ana"));
  follow();
  native.arrive("Ana's link");
  for (const state of states) become(state);
  native.deliver();
  expect(native.waiting()).toEqual([]);
  expect(store.next()).toBeNull();
});

it("offers shares that arrived signed out oldest first, each unclaimed", () => {
  const ana = setUp(signedOut);
  ana.follow();
  ana.share("First");
  ana.share("Second");
  ana.become(signedIn("ana"));
  ana.store.hold(ana.store.next()!.id);
  expect(ana.store.next()).toMatchObject({ text: "Second", unclaimed: true });
});

it("claims a share from a cold launch once it knows who is signed in", () => {
  const { native, store, become, follow } = setUp({ status: "loading" });
  native.arrive("Before launch");
  follow();
  expect(store.next()).toBeNull();
  become({ status: "unreadable", what: "sign-in" });
  expect(store.next()).toBeNull();
  become(signedIn("ana"));
  expect(store.next()).toMatchObject({ text: "Before launch", unclaimed: false });
});

it("keeps a share that arrives signed out, and leaves its home to be chosen", () => {
  const { native, store, share, become, follow } = setUp(signedOut);
  const stop = follow();
  share("While signed out");
  expect(store.next()).toBeNull();
  become(signedIn("ana"));
  const next = store.next()!;
  expect(next).toMatchObject({ text: "While signed out", unclaimed: true });
  share("Second");
  expect(store.get(next.id)).toEqual(next);
  store.hold(next.id);
  expect(store.get(next.id)).toBeNull();
  expect(store.next()).toMatchObject({ text: "Second", unclaimed: false });
  // What waits stays on the native list, which holds its limit, until a form takes it.
  expect(native.waiting()).toEqual(["Second"]);
  stop();
  share("After");
  expect(store.next()).toMatchObject({ text: "Second" });
});
