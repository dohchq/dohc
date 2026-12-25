import { describe, expect, it } from "vitest";
import { WindowAccount } from "./windowAccount";

const A = { key: "server#ana", relay: "https://relay.example.test" };
const B = { key: "server#ben", relay: "https://relay.example.test" };
const nobody = { account: null, expired: false, relay: null };

/** Main's session events, as the credential cache and the sign-in handlers report them. */
function main() {
  const account = new WindowAccount();
  let changing = 0;
  return {
    account,
    now: () => {
      const { account: who, expired, relay } = account.tell();
      return { account: who, expired, relay };
    },
    /** One sign-in: the cache clears, and `load` says whose credentials the store then had. */
    signIn() {
      account.held(null);
      account.signInStarted();
      changing++;
      return (loaded?: typeof A | null) => {
        if (loaded !== undefined) account.held(loaded);
        changing--;
        if (changing === 0) account.settled();
      };
    },
    signOut() {
      account.held(null);
      account.signedOut();
    },
  };
}

describe("the window's account", () => {
  it("is nobody until a sign-in is found, and says each answer in order", () => {
    const { account } = main();
    const first = account.tell(),
      second = account.tell();
    expect(first).toMatchObject(nobody);
    expect(second.answer).toBeGreaterThan(first.answer);
    expect(second.changes).toBe(first.changes);
  });

  it("changes when another account's sign-in finishes, not when it starts", () => {
    const m = main();
    m.account.held(A);
    const before = m.account.tell();
    const finish = m.signIn();
    expect(m.now().account).toBe(A.key);
    finish(B);
    expect(m.now()).toEqual({ account: B.key, expired: false, relay: B.relay });
    expect(m.account.tell().changes).toBeGreaterThan(before.changes);
  });

  it.each([
    ["only the clean-up failed", B, { account: B.key, expired: false, relay: B.relay }],
    ["no credentials are left", undefined, nobody],
    ["the store reads empty", null, nobody],
  ])("after a sign-in that reports an error, is whoever main holds: %s", (_, loaded, expected) => {
    for (const start of [null, A]) {
      const m = main();
      if (start) m.account.held(start);
      m.signIn()(loaded);
      expect(m.now()).toEqual(expected);
    }
  });

  it("stays the same when the same account signs in again, at another relay address too", () => {
    const m = main();
    m.account.held(A);
    const before = m.account.tell();
    m.signIn()({ ...A, relay: "https://other.example.test" });
    expect(m.account.tell()).toMatchObject({
      account: A.key,
      expired: false,
      relay: "https://other.example.test",
      changes: before.changes,
    });
  });

  it("is nobody after signing out, also when the session had already run out", () => {
    for (const expire of [false, true]) {
      const m = main();
      m.account.held(A);
      if (expire) m.account.held(null);
      m.signOut();
      expect(m.now()).toEqual(nobody);
    }
  });

  it("stays the account whose session ran out, marked expired, until it signs in again", () => {
    const m = main();
    m.account.held(A);
    const before = m.account.tell();
    m.account.held(null);
    expect(m.account.tell()).toMatchObject({
      account: A.key,
      expired: true,
      changes: before.changes,
    });
    m.signIn()(A);
    expect(m.account.tell()).toMatchObject({
      account: A.key,
      expired: false,
      changes: before.changes,
    });
  });

  it("stays the account that signed in when its session runs out before the sign-in ends", () => {
    const m = main();
    m.account.held(A);
    const finish = m.signIn();
    m.account.held(B);
    m.account.held(null);
    finish();
    expect(m.now()).toMatchObject({ account: B.key, expired: true });
  });

  it("counts the account in between when two sign-ins overlap", () => {
    const m = main();
    m.account.held(A);
    const before = m.account.tell();
    const first = m.signIn();
    m.account.held(B);
    const second = m.signIn();
    first();
    second(A);
    const after = m.account.tell();
    expect(after.account).toBe(A.key);
    expect(after.changes).toBeGreaterThan(before.changes);
  });

  it("is nobody when the last of two overlapping sign-ins fails, whichever ends last", () => {
    for (const lastFirst of [false, true]) {
      const m = main();
      m.account.held(A);
      const first = m.signIn();
      m.account.held(B);
      const second = m.signIn();
      for (const finish of lastFirst ? [second, first] : [first, second]) finish();
      expect(m.now()).toEqual(nobody);
    }
  });

  it("asks to be told when an account is found after the window heard nobody", () => {
    const m = main();
    m.account.held(A);
    // The window hasn't asked yet, so its own question will say so.
    expect(m.account.untold).toBe(false);
    const late = main();
    late.account.tell();
    late.account.held(null);
    expect(late.account.untold).toBe(false);
    late.account.held(A);
    expect(late.account.untold).toBe(true);
    late.account.tell();
    expect(late.account.untold).toBe(false);
  });

  it("knows a deleted account as its own while its session is expired", () => {
    const m = main();
    m.account.held(A);
    m.account.held(null);
    expect(m.account.is(A.key)).toBe(true);
    expect(m.account.is(B.key)).toBe(false);
  });

  describe("a removal with no session", () => {
    const own = { account: A.key, removes: true, owner: A.key };
    const expired = () => {
      const m = main();
      m.account.held(A);
      m.account.held(null);
      return m;
    };

    it("is taken from the open list of the account whose session ran out, and nothing else is", () => {
      const { account } = expired();
      expect(account.takesSave(own, null)).toBe(true);
      // A list that moved before its home had a server names no owner.
      expect(account.takesSave({ ...own, owner: null }, null)).toBe(true);
      expect(account.takesSave({ ...own, removes: false }, null)).toBe(false);
      expect(account.takesSave({ ...own, account: B.key }, null)).toBe(false);
      expect(account.takesSave({ ...own, account: B.key, owner: B.key }, null)).toBe(false);
      expect(account.takesSave({ ...own, account: null }, null)).toBe(false);
      expect(account.takesSave({ ...own, owner: B.key }, null)).toBe(false);
      expect(account.takesSave({ ...own, copyToken: "old" }, null)).toBe(false);
    });

    it("is taken while main reads A's saved sign-in again, which gives it no session for a moment", () => {
      const m = main();
      m.account.held(A);
      expect(m.account.takesSave(own, null)).toBe(true);
      expect(m.account.takesSave({ ...own, removes: false }, null)).toBe(false);
      expect(m.account.takesSave({ ...own, account: B.key, owner: B.key }, null)).toBe(false);
    });

    it("ends once A signs out or its account is deleted", () => {
      const m = expired();
      m.signOut();
      expect(m.account.takesSave(own, null)).toBe(false);
    });

    it("ends once B signs in, also while that sign-in goes on, and A's own session takes it as before", () => {
      const m = expired();
      m.account.signInStarted();
      expect(m.account.takesSave(own, null)).toBe(true);
      // B's credentials came, and the windows haven't heard yet.
      expect(m.account.takesSave(own, B.key)).toBe(false);
      m.account.held(B);
      expect(m.account.takesSave(own, B.key)).toBe(false);
      m.account.held(null);
      expect(m.account.takesSave(own, null)).toBe(false);
      m.account.held(A);
      expect(m.account.takesSave(own, A.key)).toBe(true);
      expect(m.account.takesSave({ ...own, removes: false }, A.key)).toBe(true);
    });
  });

  it("gives a signed-out copy a token that ends with the state it was given in", () => {
    const m = main();
    m.account.held(A);
    expect(m.account.copyToken()).toBeNull();
    m.account.held(null);
    const expired = m.account.copyToken()!;
    expect(m.account.takes(expired)).toBe(true);
    expect(m.account.copyToken()).toBe(expired);
    m.signOut();
    expect(m.account.takes(expired)).toBe(false);
    const signedOut = m.account.copyToken()!;
    expect(m.account.takes(signedOut)).toBe(true);
    m.account.held(A);
    expect(m.account.takes(signedOut)).toBe(false);
    m.signOut();
    expect(m.account.takes(signedOut)).toBe(false);
  });
});
