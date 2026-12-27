import type { Fetch } from "./client";
import type { AccountState, EndedSignIn, SignInStore, StoredSignIn } from "./account";

// Tests only: a server whose answers each test scripts, and a token store in memory.

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

export type Answer =
  | {
      readonly status: number;
      readonly body?: unknown;
      readonly bytes?: Uint8Array;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | "offline";
type Route = (call: Call) => Answer | Promise<Answer>;

export function testServer(origin = "https://dohc.example.com") {
  const routes = new Map<string, Route[]>();
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const path = url.slice(origin.length);
    const method = init.method ?? "GET";
    const headers = { ...(init.headers as Record<string, string> | undefined) };
    const call: Call = {
      method,
      path,
      headers,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      signal: init.signal!,
    };
    calls.push(call);
    const queue = routes.get(`${method} ${path}`);
    const route = queue && queue.length > 1 ? queue.shift()! : queue?.[0];
    if (!route)
      return new Response(JSON.stringify({ ok: false, code: "not_found" }), { status: 404 });
    // A request aborts the moment its signal does, as a real fetch does.
    const answer = await Promise.race([
      Promise.resolve(route(call)),
      new Promise<never>((_, reject) => {
        if (call.signal.aborted) reject(new Error("aborted"));
        call.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    ]);
    if (answer === "offline") throw new TypeError("Network request failed");
    const payload =
      answer.bytes !== undefined
        ? new Uint8Array(answer.bytes)
        : answer.body === undefined
          ? null
          : JSON.stringify(answer.body);
    return new Response(payload, {
      status: answer.status,
      ...(answer.headers ? { headers: answer.headers } : {}),
    });
  };
  return {
    origin,
    fetch,
    calls,
    /** Answers each listed request in turn, then repeats the last answer. */
    on(method: string, path: string, ...answers: (Answer | Route)[]) {
      routes.set(
        `${method} ${path}`,
        answers.map((answer) => (typeof answer === "function" ? answer : () => answer)),
      );
    },
    paths: () => calls.map((call) => `${call.method} ${call.path}`),
  };
}

/** A promise the test settles. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function stubAccount(initial: AccountState) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    move(next: AccountState) {
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

export function memoryStore(initial: StoredSignIn | null = null) {
  const log: string[] = [];
  let value: StoredSignIn | EndedSignIn | null = initial;
  let loading: Promise<void> | null = null;
  let failingClears = 0;
  let failingLoads = 0;
  const store: SignInStore = {
    async load() {
      if (loading) await loading;
      if (failingLoads > 0) {
        failingLoads -= 1;
        throw new Error("keychain refused the read");
      }
      return value;
    },
    async save(next) {
      if (!("token" in next)) {
        log.push("end");
        if (failingClears > 0) throw new Error("keychain refused the write");
      } else log.push("save");
      value = next;
    },
    async clear() {
      log.push("clear");
      if (failingClears > 0) {
        failingClears -= 1;
        throw new Error("keychain refused the delete");
      }
      value = null;
    },
  };
  const hold = () => {
    const held = deferred<void>();
    return { promise: held.promise, release: () => held.resolve() };
  };
  return {
    store,
    log,
    /** The sign-in with its token, or null once the token is gone. */
    current: () => (value && "token" in value ? value : null),
    /** Holds every load until the returned function runs. */
    holdLoads() {
      const held = hold();
      loading = held.promise;
      return () => {
        loading = null;
        held.release();
      };
    },
    /** The next `count` loads fail. */
    failLoads(count: number) {
      failingLoads = count;
    },
    /** The next `count` clears fail. */
    failClears(count: number) {
      failingClears = count;
    },
  };
}

/** A relay Notice row as the phone's scope sends it. It expires at 10,000,000 ms: test clocks run before. */
export function relayRow(noticeId: string, fields: Record<string, unknown> = {}) {
  return {
    noticeId,
    changeSeq: 1,
    workspaceId: "w1",
    recipientShareId: null,
    kind: "agent-run",
    senderKind: "agent",
    senderUserId: "u-agent",
    senderLabel: "Nova",
    title: `Nova replied (${noticeId})`,
    body: "The train leaves at 8:09.",
    target: { thread: "thread-1", message: "m-1" },
    originInstallId: "laptop",
    createdAtMs: 1000,
    readAtMs: null,
    dismissedAtMs: null,
    expiresAtMs: 10_000_000,
    removed: false,
    ...fields,
  };
}

/** A page of Notices as the relay answers it. */
export function noticePageBody(notices: readonly unknown[], fields: Record<string, unknown> = {}) {
  return {
    ok: true,
    notices,
    nextCursor: "1",
    hasMore: false,
    replace: false,
    personalAgentsRevision: 1,
    ...fields,
  };
}

/** The server lists this phone's session and ends it when asked, as a Sign out needs. */
export function serveSessionEnd(server: ReturnType<typeof testServer>) {
  server.on("GET", "/sync/account/sessions", {
    status: 200,
    body: {
      ok: true,
      sessions: [
        { sessionId: "s-other", createdAtMs: 1, client: "Mac", current: false },
        { sessionId: "s-phone", createdAtMs: 2, client: "iPhone", current: true },
      ],
    },
  });
  server.on("POST", "/sync/account/sessions/s-phone/revoke", {
    status: 200,
    body: { ok: true, sessionId: "s-phone" },
  });
}
