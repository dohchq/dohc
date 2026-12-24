import { describe, expect, it } from "vitest";
import { ipcWireError, readError } from "../ipc/errorWords";
import type { CloudCredentials, DeletedAccount } from "./cloudCredentialStore";
import { createCloudLogin, type CloudLoginStore, type InvalidSessionMarker } from "./cloudLogin";
import { DRIVE_SERVER_ORIGIN } from "./cloudConfiguration";
import { deferred } from "../testing/deferred";

function memoryStore(): CloudLoginStore & {
  saved: CloudCredentials | null;
  invalidMarker: InvalidSessionMarker | null;
  deletedAccounts: DeletedAccount[];
} {
  const box = {
    saved: null as CloudCredentials | null,
    invalidMarker: null as InvalidSessionMarker | null,
    deletedAccounts: [] as DeletedAccount[],
    async loadDeletedAccounts() {
      return box.deletedAccounts;
    },
    async saveDeletedAccounts(accounts: DeletedAccount[]) {
      box.deletedAccounts = accounts;
    },
    async load() {
      return box.saved;
    },
    async loadAccount() {
      return box.saved && { serverUrl: box.saved.serverUrl, email: box.saved.email };
    },
    async save(credentials: CloudCredentials) {
      box.saved = credentials;
    },
    async clear() {
      box.saved = null;
    },
    async loadInvalidMarker() {
      return box.invalidMarker;
    },
    async saveInvalidMarker(marker: InvalidSessionMarker) {
      box.invalidMarker = marker;
    },
    async clearInvalidMarker() {
      box.invalidMarker = null;
    },
  };
  return box;
}

type Route = (init?: RequestInit) => { status?: number; body: unknown };

function fakeFetch(routes: Record<string, Route>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/.well-known/dohc-server"))
      return Response.json({
        version: 1,
        authUrl: "https://cloud.test",
        relayUrl: "https://cloud.test",
        shareUrl: "https://cloud.test",
      });
    const route = Object.entries(routes).find(([suffix]) => url.endsWith(suffix))?.[1];
    if (!route) return new Response("not found", { status: 404 });
    const { status = 200, body } = route(init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

const DEVICE = {
  device_code: "dev-123",
  user_code: "ABCD1234",
  verification_uri: "https://cloud.test/device",
  verification_uri_complete: "https://cloud.test/device?user_code=ABCD1234",
};

describe("cloud device-flow login", () => {
  it("keeps the discovery advice for self-hosted servers", async () => {
    const login = createCloudLogin({
      store: memoryStore(),
      fetch: async () => new Response(null, { status: 521 }),
    });
    await expect(login.start("https://cloud.test")).rejects.toThrow("Check the server setup.");
  });

  it("reports an unreachable Drive without blaming the server address", async () => {
    const login = createCloudLogin({
      store: memoryStore(),
      fetch: async () => {
        throw new TypeError("fixture@example.test could not reach /device?user_code=SECRET");
      },
    });
    const error = await login.start(DRIVE_SERVER_ORIGIN).catch((cause: unknown) => cause);
    expect(readError(String(ipcWireError(error)))).toMatchObject({
      words: "Could not connect to dohc Drive.",
      cause: "Error [drive-discovery-network]: Could not connect to dohc Drive.",
    });
  });

  it.each([
    ["dohc-server", 521],
    ["code", 521],
    ["code", 403],
    ["code", 408],
    ["token", 521],
    ["token", 429],
    ["get-session", 521],
    ["dohc-server", 200],
    ["code", 200],
    ["token", 200],
    ["get-session", 200],
  ] as const)("reports a Drive connection failure during %s on HTTP %i", async (stage, status) => {
    const store = memoryStore();
    const origin = DRIVE_SERVER_ORIGIN;
    const login = createCloudLogin({
      store,
      fetch: async (url) => {
        const step = new URL(String(url)).pathname.split("/").pop();
        if (step === stage)
          return status === 200
            ? new Response("<html>Sign in to Wi-Fi</html>")
            : Response.json(
                {
                  error: "unavailable",
                  email: "fixture@example.test",
                  verification_uri: "/device?user_code=SECRET",
                },
                { status },
              );
        if (step === "dohc-server")
          return Response.json({
            version: 1,
            authUrl: origin,
            shareUrl: origin,
            relayUrl: origin,
          });
        if (step === "code")
          return Response.json({ ...DEVICE, verification_uri_complete: origin + "/device" });
        if (step === "token") return Response.json({ access_token: "fixture" });
        throw new Error("Unexpected request");
      },
    });
    const attempt = async () => {
      await login.start(origin);
      return login.poll();
    };
    const error = await attempt().catch((cause: unknown) => cause);
    const where =
      stage === "dohc-server" ? "discovery" : stage === "get-session" ? "session" : stage;
    expect(readError(String(ipcWireError(error)))).toMatchObject({
      words: "Could not connect to dohc Drive.",
      cause: `Error [drive-${where}-http-${status}]: Could not connect to dohc Drive.`,
    });
    expect(store.saved).toBeNull();
  });

  it.each(["offline", "descriptor", "refused", "code body", "poll", "poll body"])(
    "reports cancellation when a replaced Drive request fails (%s)",
    async (failure) => {
      const waiting = deferred();
      const resume = deferred();
      const self = fakeFetch({
        "/api/auth/device/code": () => ({ body: DEVICE }),
        "/api/auth/device/token": () => ({ status: 400, body: { error: "authorization_pending" } }),
      });
      const pause = () => {
        waiting.resolve();
        return resume.promise;
      };
      const login = createCloudLogin({
        store: memoryStore(),
        fetch: async (url, init) => {
          const { origin, pathname } = new URL(String(url));
          if (origin !== DRIVE_SERVER_ORIGIN) return self.impl(url, init);
          if (pathname.endsWith("dohc-server")) {
            if (failure === "offline" || failure === "descriptor") {
              await pause();
              if (failure === "offline") throw new TypeError("offline");
              return Response.json({});
            }
            return Response.json({
              version: 1,
              authUrl: origin,
              relayUrl: origin,
              shareUrl: origin,
            });
          }
          if (pathname.endsWith("/code") && failure.startsWith("poll"))
            return Response.json({ ...DEVICE, verification_uri_complete: origin + "/device" });
          if (failure.endsWith("body")) {
            const response = new Response("unreadable");
            response.json = async () => {
              await pause();
              throw new SyntaxError("invalid body");
            };
            return response;
          }
          await pause();
          return new Response(null, { status: failure === "refused" ? 403 : 521 });
        },
      });
      const first = login.start(DRIVE_SERVER_ORIGIN).then(({ attempt }) => login.poll({ attempt }));
      await waiting.promise;
      const second = await login.start("https://cloud.test");
      resume.resolve();
      await expect(first).rejects.toThrow("Server sign-in was cancelled.");
      await expect(login.poll({ attempt: second.attempt })).resolves.toEqual({ status: "pending" });
    },
  );

  it.each([
    ["access_denied", "denied"],
    ["expired_token", "expired"],
    ["authorization_pending", "pending"],
  ])("keeps the Drive device response for %s", async (error, status) => {
    const origin = DRIVE_SERVER_ORIGIN;
    const login = createCloudLogin({
      store: memoryStore(),
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/dohc-server"))
          return Response.json({ version: 1, authUrl: origin, shareUrl: origin, relayUrl: origin });
        if (path.endsWith("/code"))
          return Response.json({ ...DEVICE, verification_uri_complete: origin + "/device" });
        return Response.json({ error }, { status: 400 });
      },
    });
    await login.start(origin);
    await expect(login.poll()).resolves.toMatchObject({ status });
  });

  it.each(["https://other.test/device?user_code=ABCD1234"])(
    "rejects a verification address outside the selected server: %s",
    async (verificationUri) => {
      const { impl, calls } = fakeFetch({
        "/api/auth/device/code": () => ({
          body: { ...DEVICE, verification_uri_complete: verificationUri },
        }),
      });
      const store = memoryStore();
      const login = createCloudLogin({ store, fetch: impl });
      await expect(login.start("https://cloud.test")).rejects.toThrow("invalid sign-in address");
      expect(store.saved).toBeNull();
      expect(calls.map((call) => new URL(call.url).origin)).toEqual([
        "https://cloud.test",
        "https://cloud.test",
      ]);
      await expect(login.poll()).rejects.toThrow("No cloud login in progress");
    },
  );

  it("forbids redirecting device credentials and session tokens", async () => {
    const { impl, calls } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () => ({ body: { access_token: "secret" } }),
      "/api/auth/get-session": () => ({
        body: { user: { id: "user", email: "user@example.test" } },
      }),
    });
    const login = createCloudLogin({ store: memoryStore(), fetch: impl });
    await login.start("https://cloud.test");
    await login.poll();
    for (const { init } of calls) {
      expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(calls.at(-1)?.init?.headers).toEqual({ authorization: "Bearer secret" });
  });

  it("poll() reports pending, then persists credentials on approval — token never returned", async () => {
    let approved = false;
    const store = memoryStore();
    const { impl } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () =>
        approved
          ? { body: { access_token: "session-token-xyz" } }
          : { status: 400, body: { error: "authorization_pending" } },
      "/api/auth/get-session": () => ({
        body: { user: { email: "ice@dohc.test", id: "usr_ice" } },
      }),
    });
    const login = createCloudLogin({
      store,

      fetch: impl,
    });

    await login.start("https://cloud.test");
    expect(await login.poll()).toEqual({ status: "pending" });

    approved = true;
    const done = await login.poll();
    expect(done).toEqual({ status: "complete", email: "ice@dohc.test" });
    // Persisted for the sync engine, encrypted by the real store in prod.
    expect(store.saved).toEqual({
      serverUrl: "https://cloud.test",
      relayUrl: "https://cloud.test",
      email: "ice@dohc.test",
      userId: "usr_ice",
      token: "session-token-xyz",
    });
    expect(await login.status()).toEqual({
      connected: true,
      email: "ice@dohc.test",
      serverUrl: "https://cloud.test",
      relayUrl: "https://cloud.test",
    });
  });

  it("answers a poll that names its sign-in only for that sign-in", async () => {
    const store = memoryStore();
    const { impl, calls } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () => ({ body: { access_token: "session-token-xyz" } }),
      "/api/auth/get-session": () => ({
        body: { user: { email: "ice@dohc.test", id: "usr_ice" } },
      }),
    });
    const login = createCloudLogin({ store, fetch: impl });
    const first = await login.start("https://cloud.test");
    const second = await login.start("https://cloud.test");
    expect(second.attempt).not.toBe(first.attempt);
    const before = calls.length;
    await expect(login.poll({ attempt: first.attempt })).rejects.toThrow(
      "Server sign-in was cancelled.",
    );
    expect(calls.length).toBe(before);
    expect(store.saved).toBeNull();
    expect(await login.poll({ attempt: second.attempt })).toEqual({
      status: "complete",
      email: "ice@dohc.test",
    });
    // The request that makes the session names the app and its system for the account's device list.
    const token = calls.find(({ url }) => url.endsWith("/api/auth/device/token"))!;
    expect(new Headers(token.init?.headers).get("user-agent")).toMatch(
      /^dohc-desktop( \((Windows|Mac|Linux)\))?$/,
    );
  });

  it("saves nothing when the person cancels at the warning, and can start again", async () => {
    const store = memoryStore();
    const { impl } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () => ({ body: { access_token: "session-token-xyz" } }),
      "/api/auth/get-session": () => ({
        body: { user: { email: "ice@dohc.test", id: "usr_ice" } },
      }),
    });
    const login = createCloudLogin({ store, fetch: impl });
    await login.start("https://cloud.test");
    const asked: string[] = [];
    await expect(
      login.poll({
        confirmCredentials: async ({ userId }) => {
          asked.push(userId);
          return false;
        },
      }),
    ).rejects.toThrow("Sign-in cancelled. dohc didn't remove anything from this computer.");
    expect(asked).toEqual(["usr_ice"]);
    expect(store.saved).toBeNull();
    await expect(login.poll()).rejects.toThrow("No cloud login in progress");
    await login.start("https://cloud.test");
    await expect(login.poll({ confirmCredentials: async () => true })).resolves.toMatchObject({
      status: "complete",
    });
  });

  it("captures the Better Auth user id as the OPAQUE reactor identity (never the email)", async () => {
    // Security: the reactor author key is a replicated CRDT cell key, so
    // it must be the opaque Better Auth user id, never the raw email (PII would
    // otherwise replicate to every peer and persist in the immutable history).
    const store = memoryStore();
    const { impl } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () => ({ body: { access_token: "session-token-xyz" } }),
      "/api/auth/get-session": () => ({
        body: { user: { email: "ice@dohc.test", id: "usr_9f3a-opaque-uuid" } },
      }),
    });
    const login = createCloudLogin({
      store,

      fetch: impl,
    });
    await login.start("https://cloud.test");
    await login.poll();
    expect(store.saved).toMatchObject({
      email: "ice@dohc.test",
      userId: "usr_9f3a-opaque-uuid",
    });
    expect(store.saved?.userId).not.toBe(store.saved?.email);
  });

  it("logout() clears credentials and status reads disconnected", async () => {
    const store = memoryStore();
    store.saved = {
      serverUrl: "https://cloud.test",
      relayUrl: "https://cloud.test",
      email: "x@y.z",
      userId: "usr_x",
      token: "t",
    };
    const login = createCloudLogin({
      store,

      fetch: fakeFetch({}).impl,
    });
    const left = store.saved;
    // It answers the session it removed, for the caller to end on the server. Its own part sends nothing.
    expect(await login.logout()).toEqual(left);
    expect(store.saved).toBeNull();
    expect(await login.status()).toEqual({ connected: false });
    expect(await login.logout()).toBeNull();
  });

  it("logout() answers nothing to end when the sign-in stays or is dead, and no token for a server dohc won't call", async () => {
    const session = {
      serverUrl: "https://cloud.test",
      email: "x@y.z",
      userId: "usr_x",
      token: "t",
    };
    const kept = memoryStore();
    kept.saved = session;
    kept.clear = async () => {
      throw new Error("disk full");
    };
    await expect(createCloudLogin({ store: kept }).logout()).rejects.toThrow("disk full");

    const dead = memoryStore();
    dead.saved = session;
    dead.deletedAccounts = [{ serverUrl: session.serverUrl, userId: session.userId }];
    expect(await createCloudLogin({ store: dead }).logout()).toBeNull();
    expect(dead.saved).toBeNull();

    const clearText = memoryStore();
    clearText.saved = { ...session, serverUrl: "http://cloud.test" };
    expect(await createCloudLogin({ store: clearText }).logout()).toEqual({
      serverUrl: "http://cloud.test",
      email: session.email,
    });
    expect(clearText.saved).toBeNull();
  });
});

// The 401 path's persistent invalidation: one serialized compare-and-clear
// inside the store's mutation queue. A login save can never land between the
// check and the clear — the queue orders them whole.
describe("invalidateSessionIf", () => {
  const SESSION_A: CloudCredentials = {
    serverUrl: "https://cloud.test",
    email: "a@dohc.test",
    userId: "usr_a",
    token: "token-a",
  };

  it("cannot delete a login whose save is in flight when the 401 lands", async () => {
    const saveStarted = deferred<void>();
    const releaseSave = deferred<void>();
    const store = memoryStore();
    store.saved = SESSION_A;
    store.save = async (credentials) => {
      saveStarted.resolve(undefined);
      await releaseSave.promise;
      store.saved = credentials;
    };
    const { impl } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () => ({
        body: { access_token: "token-b" },
      }),
      "/api/auth/get-session": () => ({
        body: { user: { email: "b@dohc.test", id: "usr_b" } },
      }),
    });
    const login = createCloudLogin({
      store,

      fetch: impl,
    });

    await login.start("https://cloud.test");
    const polling = login.poll();
    await saveStarted.promise;
    // The outgoing session's 401 arrives while B's save holds the queue.
    const invalidating = login.invalidateSessionIf({
      serverUrl: SESSION_A.serverUrl,
      userId: SESSION_A.userId,
      token: SESSION_A.token,
    });
    releaseSave.resolve(undefined);

    await expect(polling).resolves.toEqual({
      status: "complete",
      email: "b@dohc.test",
    });
    await invalidating;
    expect(store.saved).toMatchObject({ userId: "usr_b", token: "token-b" });
    await expect(login.credentials()).resolves.toMatchObject({
      userId: "usr_b",
    });
  });

  it("tombstones a dead session whose deletion failed until a retry succeeds", async () => {
    const store = memoryStore();
    store.saved = SESSION_A;
    let clearFails = true;
    const realClear = store.clear.bind(store);
    store.clear = async () => {
      if (clearFails) throw new Error("store unavailable");
      await realClear();
    };
    const login = createCloudLogin({
      store,

      fetch: fakeFetch({}).impl,
    });
    const identity = {
      serverUrl: SESSION_A.serverUrl,
      userId: SESSION_A.userId,
      token: SESSION_A.token,
    };

    // The deletion fails loudly — and the dead record stops answering. The
    // marker also persists, so a restart cannot resurrect the session.
    await expect(login.invalidateSessionIf(identity)).rejects.toThrow("store unavailable");
    expect(store.saved).toEqual(SESSION_A);
    expect(store.invalidMarker).not.toBeNull();
    await expect(login.status()).resolves.toEqual({ connected: false });
    await expect(login.credentials()).resolves.toBeNull();

    clearFails = false;
    await login.invalidateSessionIf(identity);
    expect(store.saved).toBeNull();
    expect(store.invalidMarker).toBeNull();
    await expect(login.status()).resolves.toEqual({ connected: false });
  });

  it("keeps a dead session dead across restart and deletes it on load", async () => {
    const store = memoryStore();
    store.saved = SESSION_A;
    let clearFails = true;
    const realClear = store.clear.bind(store);
    store.clear = async () => {
      if (clearFails) throw new Error("store unavailable");
      await realClear();
    };
    const identity = {
      serverUrl: SESSION_A.serverUrl,
      userId: SESSION_A.userId,
      token: SESSION_A.token,
    };
    const beforeRestart = createCloudLogin({
      store,

      fetch: fakeFetch({}).impl,
    });
    await expect(beforeRestart.invalidateSessionIf(identity)).rejects.toThrow("store unavailable");
    expect(store.invalidMarker).not.toBeNull();

    clearFails = false;
    const afterRestart = createCloudLogin({
      store,

      fetch: fakeFetch({}).impl,
    });
    await expect(afterRestart.status()).resolves.toEqual({ connected: false });
    expect(store.saved).toBeNull();
    expect(store.invalidMarker).toBeNull();
    await expect(afterRestart.credentials()).resolves.toBeNull();
  });
});

describe("invalidateAccount", () => {
  const SESSION_A: CloudCredentials = {
    serverUrl: "https://cloud.test",
    email: "a@dohc.test",
    userId: "usr_a",
    token: "token-a",
  };
  const ACCOUNT_A = { serverUrl: SESSION_A.serverUrl, userId: SESSION_A.userId };

  // A sign-in whose get-session answer the test holds, so the server reads the
  // session before deletion and the poll saves after it.
  function heldSessionFetch(user: { id: string; email: string }) {
    const asked = deferred<void>();
    const answer = deferred<void>();
    const { impl } = fakeFetch({
      "/api/auth/device/code": () => ({ body: DEVICE }),
      "/api/auth/device/token": () => ({ body: { access_token: "token-late" } }),
      "/api/auth/get-session": () => ({ body: { user } }),
    });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/api/auth/get-session")) {
        asked.resolve(undefined);
        await answer.promise;
      }
      return impl(input, init);
    }) as typeof fetch;
    return { fetchImpl, asked: asked.promise, answer: () => answer.resolve(undefined) };
  }

  it("refuses a sign-in that read the session before deletion, also after a restart", async () => {
    const store = memoryStore();
    const held = heldSessionFetch({ id: SESSION_A.userId, email: SESSION_A.email });
    const login = createCloudLogin({ store, fetch: held.fetchImpl });
    await login.start("https://cloud.test");
    const polling = login.poll();
    await held.asked;

    await login.invalidateAccount(ACCOUNT_A);
    held.answer();

    await expect(polling).rejects.toThrow("You deleted this account on this server.");
    expect(store.saved).toBeNull();
    expect(store.deletedAccounts).toEqual([ACCOUNT_A]);
    await expect(login.status()).resolves.toEqual({ connected: false });
    await expect(login.poll()).rejects.toThrow("No cloud login in progress");

    const restarted = createCloudLogin({
      store,
      fetch: fakeFetch({
        "/api/auth/device/code": () => ({ body: DEVICE }),
        "/api/auth/device/token": () => ({ body: { access_token: "token-again" } }),
        "/api/auth/get-session": () => ({
          body: { user: { id: SESSION_A.userId, email: SESSION_A.email } },
        }),
      }).impl,
    });
    await restarted.start("https://cloud.test");
    await expect(restarted.poll()).rejects.toThrow("You deleted this account on this server.");
    expect(store.saved).toBeNull();
    await expect(restarted.status()).resolves.toEqual({ connected: false });
    await expect(restarted.credentials()).resolves.toBeNull();
  });

  it("tombstones the account's current token when the clear fails", async () => {
    const store = memoryStore();
    store.saved = { ...SESSION_A, token: "token-a2" };
    store.clear = async () => {
      throw new Error("store unavailable");
    };
    const login = createCloudLogin({ store, fetch: fakeFetch({}).impl });
    await expect(login.invalidateAccount(ACCOUNT_A)).rejects.toThrow("store unavailable");
    expect(store.invalidMarker).toMatchObject(ACCOUNT_A);
    await expect(login.status()).resolves.toEqual({ connected: false });
    await expect(login.credentials()).resolves.toBeNull();
  });
});
