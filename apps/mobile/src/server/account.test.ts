import { describe, expect, it, vi } from "vitest";
import { createAccount, parseSignIn, type Account, type StoredSignIn } from "./account";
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

  it("isn't signed out while the token store refuses, and signs in once the app comes forward", async () => {
    const { server, tokens, account } = setup();
    const statuses: string[] = [];
    account.subscribe(() => statuses.push(account.state().status));
    tokens.failLoads(1);
    await account.restore();
    expect(account.state()).toEqual({ status: "unreadable", what: "sign-in" });
    await account.restoreInFront();
    expect(signedIn(account).userId).toBe(SAVED.userId);
    expect(statuses).toEqual(["unreadable", "signed-in"]);

    const { signIn } = account.state() as { signIn: unknown };
    await account.restoreInFront();
    expect(signedIn(account)).toBe(signIn);
    expect(tokens.log).toEqual([]);
    expect(server.calls).toEqual([]);
  });

  it("reads again when the app comes forward during a read that then fails", async () => {
    const { tokens, account } = setup();
    const release = tokens.holdLoads();
    tokens.failLoads(1);
    void account.restore();
    const front = account.restoreInFront();
    release();
    await front;
    expect(signedIn(account).userId).toBe(SAVED.userId);
  });

  it("ends the unreadable session when a person signs in again, and signs out of nothing before that", async () => {
    const { server, tokens, account } = setup();
    tokens.failLoads(3);
    await account.restoreInFront();
    expect(account.state()).toEqual({ status: "unreadable", what: "sign-in" });
    await account.startOver();
    expect(account.state()).toMatchObject({ status: "signed-out", origin: null, ended: false });
    tokens.failLoads(0);
    serveSignIn(server);
    serveSessionEnd(server);
    await expect(account.signIn(server.origin, vi.fn())).resolves.toBe("signed-in");
    expect(tokens.current()?.token).toBe("tok-2");
    await vi.waitFor(() =>
      expect(server.calls.at(-1)).toMatchObject({
        path: "/sync/account/sessions/s-phone/revoke",
        headers: { authorization: `Bearer ${SAVED.token}` },
      }),
    );
  });

  it("keeps the saved sign-in when it can be read after all", async () => {
    const { server, tokens, account } = setup();
    tokens.failLoads(1);
    await account.restore();
    const release = tokens.holdLoads();
    const front = account.restoreInFront();
    const over = account.startOver();
    release();
    await Promise.all([front, over]);
    expect(signedIn(account).userId).toBe(SAVED.userId);
    expect(server.calls).toEqual([]);
  });

  it("leaves the saved sign-in and its session alone when the sign-in that would replace it is cancelled", async () => {
    const { server, tokens, account } = setup();
    tokens.failLoads(2);
    await account.restore();
    await account.startOver();
    serveSignIn(server);
    serveSessionEnd(server);
    const release = tokens.holdLoads();
    let replacing = false;
    const load = tokens.store.load.bind(tokens.store);
    tokens.store.load = () => {
      replacing = true;
      return load();
    };
    const signIn = account.signIn(server.origin, vi.fn());
    await vi.waitFor(() => expect(replacing).toBe(true));
    account.cancelSignIn();
    release();
    expect(await signIn).toBe("cancelled");
    await vi.waitFor(() =>
      expect(server.paths().filter((path) => path.endsWith("/revoke"))).toHaveLength(1),
    );
    expect(tokens.current()).toEqual(SAVED);
    const ended = server.calls.filter((call) => call.path.endsWith("/revoke"));
    expect(ended.map((call) => call.headers.authorization)).toEqual(["Bearer tok-2"]);
  });

  it("keeps a Sign out pending when the sign-in after it can't be saved", async () => {
    const server = testServer();
    const tokens = memoryStore(SAVED);
    const { pending, rows } = memoryPending();
    await pending.begin(SAVED);
    const launch = (store = tokens.store) =>
      createAccount({
        store,
        fetch: server.fetch,
        pendingSignOuts: pending,
        sleep: async () => {},
      });
    const refusing = { ...tokens.store, save: () => Promise.reject(new Error("keychain")) };
    const account = launch(refusing);
    tokens.failLoads(2);
    await account.restore();
    await account.startOver();
    serveSignIn(server, { status: 200, body: { user: { id: "u-1", email: SAVED.email } } });
    serveSessionEnd(server);
    await expect(account.signIn(SAVED.origin, vi.fn())).rejects.toThrow("keychain");
    expect(rows.size).toBe(1);
    const next = launch();
    await next.restore();
    expect(next.state()).toMatchObject({ status: "signed-out" });
  });
});

describe("signing in", () => {
  it("finishes the account read after a drop without spending the device code again", async () => {
    const { server, tokens, account } = setup(null);
    await account.restore();
    serveSignIn(server);
    server.on("GET", "/api/auth/get-session", "offline", {
      status: 200,
      body: { user: { id: "u-1", email: SAVED.email } },
    });
    const steps: string[] = [];
    const code = vi.fn();
    const signIn = account.signIn(
      server.origin,
      code,
      (active) => steps.push(active ? "reconnecting" : "reconnected"),
      () => steps.push("approved"),
    );
    expect(await signIn).toBe("signed-in");
    expect(tokens.current()?.userId).toBe("u-1");
    expect(code).toHaveBeenCalledOnce();
    expect(steps).toEqual(["approved", "reconnecting", "reconnected"]);
    expect(server.paths().filter((path) => path.endsWith("/token"))).toHaveLength(1);
  });

  it("keeps trying the account read after the spent code expires", async () => {
    let clock = 0;
    const server = testServer();
    const tokens = memoryStore(null);
    const account = createAccount({
      store: tokens.store,
      fetch: server.fetch,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    });
    await account.restore();
    serveSignIn(server);
    server.on("GET", "/api/auth/get-session", "offline", "offline", () => {
      expect(clock).toBeGreaterThan(20_000);
      return { status: 200, body: { user: { id: "u-1", email: SAVED.email } } };
    });
    server.on("POST", "/api/auth/device/code", {
      status: 200,
      body: { device_code: "d", user_code: "ABCD", interval: 5, expires_in: 6 },
    });
    expect(await account.signIn(server.origin, vi.fn())).toBe("signed-in");
    expect(tokens.current()?.userId).toBe("u-1");
  });

  it("ends a cancelled attempt's session once the server answers again", async () => {
    const { server, tokens, account } = setup(null);
    await account.restore();
    serveSignIn(server);
    server.on("GET", "/api/auth/get-session", "offline");
    serveSessionEnd(server);
    server.on("GET", "/sync/account/sessions", "offline", "offline", SESSIONS);
    const cancelled = await account.signIn(server.origin, vi.fn(), () => account.cancelSignIn());
    expect(cancelled).toBe("cancelled");
    await vi.waitFor(() =>
      expect(server.paths().filter((path) => path.endsWith("/revoke"))).toHaveLength(1),
    );
    expect(tokens.current()).toBeNull();
  });

  it("cancels a reconnect without polling again or saving a session", async () => {
    const { server, tokens, account } = setup(null);
    await account.restore();
    serveSignIn(server);
    server.on("POST", "/api/auth/device/token", "offline", {
      status: 200,
      body: { access_token: "unused" },
    });
    const cancelled = await account.signIn(server.origin, vi.fn(), () => account.cancelSignIn());
    expect(cancelled).toBe("cancelled");
    expect(server.calls).toHaveLength(2);
    expect(tokens.current()).toBeNull();
  });

  it.each([
    [SAVED.origin, "u-1", "home-b"],
    [SAVED.origin, "u-2", undefined],
    ["https://another.example.org", "u-1", undefined],
  ] as const)(
    "resumes only the same owner on the same server (%s, %s)",
    async (origin, userId, expected) => {
      const server = testServer();
      const next = testServer(origin);
      const account = createAccount({
        store: memoryStore(SAVED).store,
        fetch: (url, init) => (url.endsWith("/workspaces") ? server : next).fetch(url, init),
        sleep: async () => {},
        currentOwnerHome: () => "home-b",
      });
      await account.restore();
      server.on("GET", "/sync/account/workspaces", { status: 401 });
      await expect(listWorkspaces(signedIn(account).client)).rejects.toMatchObject({
        problem: "signed-out",
      });
      serveSignIn(next, { status: 200, body: { user: { id: userId, email: SAVED.email } } });
      await account.signIn(origin, vi.fn());
      expect(signedIn(account).resumeHome).toBe(expected);
    },
  );

  it("offers the ended sign-in again after a relaunch, until someone signs in or out", async () => {
    const server = testServer();
    const { store } = memoryStore(SAVED);
    const launch = async () => {
      const account = createAccount({
        store,
        fetch: server.fetch,
        sleep: async () => {},
        currentOwnerHome: () => "home-b",
      });
      await account.restore();
      return account;
    };
    const end = async (account: Account) => {
      server.on("GET", "/sync/account/workspaces", { status: 401 });
      await expect(listWorkspaces(signedIn(account).client)).rejects.toMatchObject({
        problem: "signed-out",
      });
      await vi.waitFor(async () =>
        expect(await store.load()).toEqual({
          origin: SAVED.origin,
          userId: SAVED.userId,
          home: "home-b",
        }),
      );
    };
    await end(await launch());
    const relaunched = await launch();
    expect(relaunched.state()).toMatchObject({ origin: SAVED.origin, ended: true });

    serveSignIn(server, { status: 200, body: { user: { id: "u-1", email: SAVED.email } } });
    await relaunched.signIn(SAVED.origin, vi.fn());
    expect(signedIn(relaunched).resumeHome).toBe("home-b");

    await end(relaunched);
    await (await launch()).signOut();
    expect((await launch()).state()).toMatchObject({ origin: null, ended: false });

    // Signing out says so when what it should delete is still there.
    await store.save({ origin: SAVED.origin, userId: SAVED.userId, home: null });
    const stuck = await launch();
    vi.spyOn(store, "clear").mockRejectedValueOnce(new Error("Keychain"));
    await expect(stuck.signOut()).rejects.toThrow("Keychain");
    await stuck.signOut();
    expect(await store.load()).toBeNull();
  });

  it("reads back a saved or ended sign-in, and nothing damaged", () => {
    const ended = { origin: SAVED.origin, userId: "u-1", home: null };
    expect(parseSignIn(JSON.stringify(SAVED))).toEqual(SAVED);
    expect(parseSignIn(JSON.stringify(ended))).toEqual(ended);
    for (const damaged of [
      "{",
      "null",
      JSON.stringify({ ...SAVED, email: undefined }),
      JSON.stringify({ ...SAVED, origin: "not an address" }),
      JSON.stringify({ ...ended, origin: "not an address" }),
      JSON.stringify({ ...ended, origin: SAVED.origin + "/path" }),
      JSON.stringify({ ...ended, userId: 1 }),
    ])
      expect(parseSignIn(damaged)).toBeNull();
  });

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

  /** An account whose Sign out hook waits for `cleanup`, then rejects before `leave`, as a failed outbox delete does. */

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
});
