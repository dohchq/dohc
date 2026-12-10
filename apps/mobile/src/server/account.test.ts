import { describe, expect, it, vi } from "vitest";
import { createAccount, type Account, type StoredSignIn } from "./account";
import { listWorkspaces } from "./api";
import { ServerError } from "./client";
import { type PendingSignOuts } from "./pushRegistration";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";

const SAVED: StoredSignIn = {
  origin: "https://dohc.example.com",
  token: "tok-1",
  userId: "u-1",
  email: "ice@example.com",
};
const WORKSPACES = { status: 200, body: { ok: true, workspaces: [] } };
const SESSIONS = {
  status: 200,
  body: {
    ok: true,
    sessions: [
      { sessionId: "s-other", createdAtMs: 1, client: "Mac", current: false },
      { sessionId: "s-phone", createdAtMs: 2, client: "iPhone", current: true },
    ],
  },
};

function memoryPending() {
  const rows = new Set<string>();
  const log: string[] = [];
  const key = (owner: { origin: string; userId: string }) => `${owner.origin} ${owner.userId}`;
  const pending: PendingSignOuts = {
    begin: async (owner) => {
      log.push("begin");
      rows.add(key(owner));
    },
    isPending: async (owner) => rows.has(key(owner)),
    cancel: async (owner) => {
      log.push("cancel");
      rows.delete(key(owner));
    },
    end: async (owner) => {
      log.push("end");
      rows.delete(key(owner));
    },
  };
  return { pending, rows, log };
}

function setup(saved: StoredSignIn | null = SAVED) {
  const server = testServer();
  const tokens = memoryStore(saved);
  const account = createAccount({
    store: tokens.store,
    fetch: server.fetch,
    sleep: async () => {},
  });
  return { server, tokens, account };
}

function signedIn(account: Account) {
  const state = account.state();
  if (state.status !== "signed-in") throw new Error(`expected signed-in, got ${state.status}`);
  return state.signIn;
}

function serveSignIn(
  server: ReturnType<typeof testServer>,
  account: Answer = {
    status: 200,
    body: { session: {}, user: { id: "u-2", email: "sam@example.com" } },
  },
) {
  server.on("POST", "/api/auth/device/code", {
    status: 200,
    body: { device_code: "d", user_code: "CODE1234", expires_in: 600, interval: 3 },
  });
  server.on("POST", "/api/auth/device/token", { status: 200, body: { access_token: "tok-2" } });
  server.on("GET", "/api/auth/get-session", account);
}

describe("restoring", () => {
  it("signs in with the saved token, or shows signed out without one", async () => {
    const { account } = setup();
    await account.restore();
    expect(signedIn(account)).toMatchObject({ origin: SAVED.origin, email: SAVED.email });
    const empty = setup(null);
    await empty.account.restore();
    expect(empty.account.state()).toEqual({
      status: "signed-out",
      origin: null,
      ended: false,
      forgetFailed: false,
      pendingSignOut: null,
    });
  });
});

describe("signing in", () => {
  it("saves the token with its server and account, then signs in", async () => {
    const { server, tokens, account } = setup(null);
    await account.restore();
    serveSignIn(server);
    const onCode = vi.fn();
    expect(await account.signIn(server.origin, onCode)).toBe("signed-in");
    expect(onCode).toHaveBeenCalledWith({
      userCode: "CODE1234",
      approvalUrl: "https://dohc.example.com/device?user_code=CODE1234",
    });
    expect(tokens.current()).toEqual({
      origin: server.origin,
      token: "tok-2",
      userId: "u-2",
      email: "sam@example.com",
    });
    expect(signedIn(account).email).toBe("sam@example.com");
  });

  it("supersedes an earlier sign-in: its requests abort, and it saves nothing", async () => {
    const { server, tokens, account } = setup(null);
    await account.restore();
    const held = deferred<Answer>();
    serveSignIn(server);
    server.on("GET", "/api/auth/get-session", () => held.promise);
    const first = account.signIn(server.origin, () => {});
    await vi.waitFor(() => expect(server.paths()).toContain("GET /api/auth/get-session"));
    const session = server.calls.find((call) => call.path === "/api/auth/get-session")!;
    account.cancelSignIn();
    expect(session.signal.aborted).toBe(true);
    held.resolve({ status: 200, body: { user: { id: "u-2", email: "sam@example.com" } } });
    expect(await first).toBe("cancelled");
    expect(tokens.log).not.toContain("save");
    expect(account.state()).toMatchObject({ status: "signed-out" });
  });
});

describe("the sign-in generation", () => {
  it("aborts requests in flight at sign-out, and a late answer changes nothing", async () => {
    const { server, tokens, account } = setup();
    await account.restore();
    const signIn = signedIn(account);
    const held = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => held.promise);
    serveSessionEnd(server);
    const listing = listWorkspaces(signIn.client);
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    const signingOut = account.signOut();
    expect(signIn.isCurrent()).toBe(false);
    expect(server.calls[0]!.signal.aborted).toBe(true);
    expect(account.state()).toEqual({
      status: "signed-out",
      origin: SAVED.origin,
      ended: false,
      forgetFailed: false,
      pendingSignOut: "running",
    });
    held.resolve(WORKSPACES);
    await expect(listing).rejects.toEqual(new ServerError("cancelled"));
    await signingOut;
    expect(tokens.current()).toBeNull();
    expect(account.state()).toMatchObject({ status: "signed-out", pendingSignOut: null });
  });

  it("signs out on a 401, without revoking, and deletes the token", async () => {
    const { server, tokens, account } = setup();
    await account.restore();
    server.on("GET", "/sync/account/workspaces", {
      status: 401,
      body: { ok: false, code: "unauthorized" },
    });
    await expect(listWorkspaces(signedIn(account).client)).rejects.toEqual(
      new ServerError("signed-out", 401, "unauthorized"),
    );
    expect(account.state()).toEqual({
      status: "signed-out",
      origin: SAVED.origin,
      ended: true,
      forgetFailed: false,
      pendingSignOut: null,
    });
    await vi.waitFor(() => expect(tokens.current()).toBeNull());
    expect(server.paths()).toEqual(["GET /sync/account/workspaces"]);
  });

  it("ignores a late 401 from an earlier sign-in", async () => {
    const { server, tokens, account } = setup();
    await account.restore();
    const earlier = signedIn(account);
    serveSessionEnd(server);
    await account.signOut();
    serveSignIn(server);
    await account.signIn(server.origin, () => {});
    server.on("GET", "/sync/account/workspaces", { status: 401 });
    await expect(listWorkspaces(earlier.client)).rejects.toEqual(new ServerError("cancelled"));
    expect(signedIn(account).email).toBe("sam@example.com");
    expect(tokens.current()?.token).toBe("tok-2");
  });
});

describe("signing out", () => {
  it("runs the outbox's delete before the token goes, also from a session the server ended, and never at a 401 or launch", async () => {
    const server = testServer();
    const tokens = memoryStore(SAVED);
    const order: string[] = [];
    const account = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      onSignOut: async () => {
        order.push(tokens.current() ? "outbox, token kept" : "outbox, token gone");
      },
    });
    await account.restore();
    serveSessionEnd(server);
    await account.signOut();
    expect(order).toEqual(["outbox, token kept"]);
    expect(tokens.current()).toBeNull();

    // A 401 ends the session without Sign out; Sign out after it still deletes the outbox.
    const ended = setup();
    const cleaned = vi.fn(async () => {});
    const endedAccount = createAccount({
      store: ended.tokens.store,
      fetch: ended.server.fetch,
      onSignOut: cleaned,
    });
    await endedAccount.restore();
    ended.server.on("GET", "/sync/account/workspaces", { status: 401 });
    await expect(listWorkspaces(signedIn(endedAccount).client)).rejects.toEqual(
      new ServerError("signed-out", 401),
    );
    expect(cleaned).not.toHaveBeenCalled();
    await endedAccount.signOut();
    expect(cleaned).toHaveBeenCalledTimes(1);

    // A launch with nothing saved shows signed out without running it.
    const empty = vi.fn(async () => {});
    const launched = createAccount({
      store: memoryStore(null).store,
      fetch: server.fetch,
      onSignOut: empty,
    });
    await launched.restore();
    expect(empty).not.toHaveBeenCalled();
  });

  it("ends the sign-in only when the hook calls leave, and keeps it, with its token, when the hook rejects first", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/sessions", "offline");
    const tokens = memoryStore(SAVED);
    const failing = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      onSignOut: async () => {
        throw new Error("couldn't delete");
      },
    });
    await failing.restore();
    const earlier = signedIn(failing);
    await expect(failing.signOut()).rejects.toThrow("couldn't delete");
    expect(signedIn(failing)).toBe(earlier);
    expect(earlier.isCurrent()).toBe(true);
    expect(tokens.current()).toEqual(SAVED);
    expect(server.calls).toHaveLength(0);

    serveSessionEnd(server);
    const seen: string[] = [];
    const leaving = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      onSignOut: async (leave) => {
        seen.push(leaving.state().status);
        await leave();
        seen.push(`${leaving.state().status}, token ${tokens.current() ? "kept" : "gone"}`);
        // A failure after leave is the hook's own to finish: Sign out still completes.
        throw new Error("delete continues at wake");
      },
    });
    await leaving.restore();
    await expect(leaving.signOut()).resolves.toBeUndefined();
    expect(seen).toEqual(["signed-in", "signed-out, token gone"]);
  });

  /** An account whose Sign out hook waits for `cleanup`, then rejects before `leave`, as a failed outbox delete does. */

  it("refuses a sign-in, and keeps the token, while Sign out waits for the server", async () => {
    const { server, tokens, account } = setup();
    const revoking = deferred<Answer>();
    server.on("GET", "/sync/account/sessions", () => revoking.promise);
    await account.restore();
    const ending = account.signOut();
    await vi.waitFor(() => expect(server.paths()).toContain("GET /sync/account/sessions"));
    expect(account.state()).toMatchObject({ status: "signed-out", pendingSignOut: "running" });
    serveSignIn(server);
    await expect(account.signIn(server.origin, () => {})).rejects.toThrow(
      "This phone is still signing out.",
    );
    account.cancelSignIn();
    expect(tokens.current()).toEqual(SAVED);
    serveSessionEnd(server);
    revoking.resolve(SESSIONS);
    await ending;
    expect(tokens.current()).toBeNull();
    expect(await account.signIn(server.origin, () => {})).toBe("signed-in");
  });

  it("ends this phone's session on the server first, then deletes the token", async () => {
    const { server, tokens, account } = setup();
    await account.restore();
    server.on("GET", "/sync/account/sessions", () => {
      expect(tokens.current()).toEqual(SAVED);
      return SESSIONS;
    });
    server.on("POST", "/sync/account/sessions/s-phone/revoke", () => {
      expect(tokens.current()).toEqual(SAVED);
      return { status: 200, body: { ok: true, sessionId: "s-phone" } };
    });
    await account.signOut();
    expect(tokens.log).toEqual(["clear"]);
    expect(server.paths()).toEqual([
      "GET /sync/account/sessions",
      "POST /sync/account/sessions/s-phone/revoke",
    ]);
    expect(server.calls[1]!.headers.authorization).toBe("Bearer tok-1");
    expect(account.state()).toEqual({
      status: "signed-out",
      origin: SAVED.origin,
      ended: false,
      forgetFailed: false,
      pendingSignOut: null,
    });
  });

  it("keeps the token and a pending Sign out when the server doesn't end the session, until Try again does", async () => {
    for (const fail of ["sessions", "revoke", "busy"] as const) {
      const { server, tokens, account } = setup();
      await account.restore();
      if (fail === "sessions") server.on("GET", "/sync/account/sessions", "offline");
      else server.on("GET", "/sync/account/sessions", SESSIONS);
      if (fail === "revoke") server.on("POST", "/sync/account/sessions/s-phone/revoke", "offline");
      if (fail === "busy")
        server.on("POST", "/sync/account/sessions/s-phone/revoke", { status: 503, body: {} });
      await expect(account.signOut()).rejects.toBeInstanceOf(ServerError);
      expect(account.state()).toMatchObject({ status: "signed-out", pendingSignOut: "failed" });
      expect(tokens.current()).toEqual(SAVED);

      serveSessionEnd(server);
      await account.signOut();
      expect(account.state()).toMatchObject({ status: "signed-out", pendingSignOut: null });
      expect(tokens.current()).toBeNull();
    }
  });

  it("keeps a pending Sign out in its row, and finishes it at the next launch without signing in", async () => {
    const { server, tokens } = setup();
    const { pending, rows, log } = memoryPending();
    server.on("GET", "/sync/account/sessions", "offline");
    const first = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      pendingSignOuts: pending,
    });
    await first.restore();
    await expect(first.signOut()).rejects.toBeInstanceOf(ServerError);
    expect(rows.size).toBe(1);
    expect(log).toEqual(["begin"]);

    const held = deferred<Answer>();
    server.on("GET", "/sync/account/sessions", () => held.promise);
    const relaunched = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      pendingSignOuts: pending,
    });
    const statuses: string[] = [];
    relaunched.subscribe(() => statuses.push(relaunched.state().status));
    await relaunched.restore();
    expect(relaunched.state()).toMatchObject({ status: "signed-out", pendingSignOut: "running" });
    held.resolve({ status: 401 });
    await vi.waitFor(() => expect(tokens.current()).toBeNull());
    expect(rows.size).toBe(0);
    expect(log).toEqual(["begin", "end"]);
    expect(statuses).not.toContain("signed-in");
    expect(relaunched.state()).toMatchObject({ status: "signed-out", pendingSignOut: null });
  });

  it("commits the mark while still signed in, and stays signed in with its token when it can't", async () => {
    const { server, tokens } = setup();
    serveSessionEnd(server);
    const { pending, log } = memoryPending();
    const seen: string[] = [];
    let failBegin = true;
    const account = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      onSignOut: async (leave) => {
        log.push("hook");
        await leave();
      },
      pendingSignOuts: {
        ...pending,
        begin: async (owner) => {
          seen.push(account.state().status);
          if (failBegin) throw new Error("disk full");
          await pending.begin(owner);
        },
      },
    });
    await account.restore();
    const signIn = signedIn(account);
    await expect(account.signOut()).rejects.toThrow("disk full");
    expect(signedIn(account)).toBe(signIn);
    expect(tokens.current()).toEqual(SAVED);
    expect(server.calls).toHaveLength(0);
    expect(log).toEqual([]);

    failBegin = false;
    await account.signOut();
    expect(seen).toEqual(["signed-in", "signed-in"]);
    expect(log).toEqual(["begin", "hook", "end"]);
    expect(tokens.current()).toBeNull();
  });

  it("shows a failed delete, still revokes, and never signs in with that token again", async () => {
    const { server, tokens, account } = setup();
    await account.restore();
    server.on("GET", "/sync/account/sessions", SESSIONS);
    server.on("POST", "/sync/account/sessions/s-phone/revoke", {
      status: 200,
      body: { ok: true, sessionId: "s-phone" },
    });
    tokens.failClears(1);
    await expect(account.signOut()).resolves.toBeUndefined();
    expect(account.state()).toEqual({
      status: "signed-out",
      origin: SAVED.origin,
      ended: false,
      forgetFailed: true,
      pendingSignOut: null,
    });
    expect(tokens.current()).toEqual(SAVED);
    expect(server.paths()).toContain("POST /sync/account/sessions/s-phone/revoke");
    await account.restore();
    expect(account.state()).toMatchObject({ status: "signed-out", forgetFailed: true });

    await account.retryForget();
    expect(account.state()).toMatchObject({ status: "signed-out", forgetFailed: false });
    expect(tokens.current()).toBeNull();
    const relaunched = createAccount({ store: tokens.store, fetch: server.fetch });
    await relaunched.restore();
    expect(relaunched.state()).toMatchObject({ status: "signed-out" });
  });

  it("signs out at once during a held token save, and deletes what the save wrote", async () => {
    const { server, tokens, account } = setup(null);
    await account.restore();
    serveSignIn(server);
    server.on("GET", "/sync/account/sessions", "offline");
    const release = tokens.holdSaves();
    const signing = account.signIn(server.origin, () => {});
    await vi.waitFor(() => expect(tokens.log).toEqual(["save"]));
    void account.signOut();
    expect(account.state()).toMatchObject({ status: "signed-out" });
    release();
    expect(await signing).toBe("cancelled");
    await vi.waitFor(() => expect(tokens.current()).toBeNull());
    expect(account.state()).toMatchObject({ status: "signed-out" });
  });
});
