import { expect, it } from "vitest";
import type { AccountState, SignIn } from "../server/account";
import { createSharedText } from "./sharedText";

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

function setUp(state: AccountState) {
  const waiting: { text: string; title: string | null }[] = [];
  const heard = new Set<() => void>();
  const followers = new Set<() => void>();
  const store = createSharedText({
    take: () => waiting.shift() ?? null,
    addListener: (_, listener) => (heard.add(listener), { remove: () => heard.delete(listener) }),
  });
  const share = (text: string) => {
    waiting.push({ text, title: null });
    for (const listener of heard) listener();
  };
  const become = (next: AccountState) => {
    state = next;
    for (const listener of followers) listener();
  };
  const follow = () =>
    store.follow({
      state: () => state,
      subscribe: (listener) => (followers.add(listener), () => followers.delete(listener)),
    });
  return { store, share, become, follow };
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

it("claims a share from a cold launch once it knows who is signed in", () => {
  const { store, share, become, follow } = setUp({ status: "loading" });
  share("Before launch");
  follow();
  expect(store.next()).toBeNull();
  become(signedIn("ana"));
  expect(store.next()).toMatchObject({ text: "Before launch", unclaimed: false });
});

it("keeps a share that arrives signed out, and leaves its home to be chosen", () => {
  const { store, share, become, follow } = setUp(signedOut);
  const stop = follow();
  share("While signed out");
  expect(store.next()).toBeNull();
  become(signedIn("ana"));
  const next = store.next()!;
  expect(next).toMatchObject({ text: "While signed out", unclaimed: true });
  share("Second");
  expect(store.get(next.id)).toBe(next);
  store.remove(next.id);
  expect(store.get(next.id)).toBeNull();
  expect(store.next()).toMatchObject({ text: "Second", unclaimed: false });
  stop();
  share("After");
  expect(store.next()).toMatchObject({ text: "Second" });
});
