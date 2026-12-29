import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorkspaces } from "./api";
import {
  createServerClient,
  REQUEST_TIMEOUT_MS,
  requestGenerations,
  ServerError,
  SLOW_REQUEST_TIMEOUT_MS,
} from "./client";
import { asked, COPY_READ_HOLDS_MS, COPY_READS_AT_ONCE } from "./readLane";
import { deferred, testServer, type Answer } from "./testServer";

const WORKSPACES = {
  ok: true,
  workspaces: [
    { workspaceId: "ws-1", name: "Trip", canOpen: true, showOnPhone: true, role: "owner" },
  ],
};

function client(
  server: ReturnType<typeof testServer>,
  options: { signal?: AbortSignal; onSignedOut?: () => void; timeoutMs?: number } = {},
) {
  return createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: options.signal ?? new AbortController().signal,
    ...options,
  });
}

async function problemOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ServerError);
  return (error as ServerError).problem;
}

describe("the server client", () => {
  it("cancels a download rejected by its declared length before reading it", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const api = createServerClient({
      origin: "https://dohc.example.com",
      token: "tok",
      signal: new AbortController().signal,
      fetch: async () => new Response(body, { headers: { "Content-Length": "42" } }),
    });
    await expect(api.bytes("GET", "/file", undefined, { maxBytes: 12 })).rejects.toMatchObject({
      status: 413,
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps a failed local write distinct from a failed network read", async () => {
    const server = testServer();
    server.on("GET", "/file", { status: 200, bytes: new Uint8Array([1]) });
    const failure = new Error("no space left on device");
    await expect(
      client(server).bytes("GET", "/file", undefined, {
        onChunk: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  });
  it("sends the Bearer token without cookies, and reads a checked answer", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", { status: 200, body: WORKSPACES });
    expect(await listWorkspaces(client(server))).toEqual([
      {
        workspaceId: "ws-1",
        name: "Trip",
        canOpen: true,
        showOnPhone: true,
        photoCaptureAvailable: false,
      },
    ]);
    expect(server.calls[0]!.headers.authorization).toBe("Bearer tok");
  });

  it("maps each failure to its problem", async () => {
    const cases: [Answer, string][] = [
      [{ status: 401, body: { ok: false, code: "unauthorized" } }, "signed-out"],
      [{ status: 404, body: { ok: false, code: "not_found" } }, "not-found"],
      [{ status: 503, body: { ok: false, code: "server_busy" } }, "server-busy"],
      [{ status: 429 }, "server-busy"],
      [{ status: 500, body: { ok: false, code: "internal_error" } }, "server-busy"],
      [{ status: 502 }, "server-busy"],
      [{ status: 504 }, "server-busy"],
      [{ status: 400, body: { ok: false, code: "bad_request" } }, "refused"],
      [{ status: 200, body: { ok: true, workspaces: [{ workspaceId: "ws-1" }] } }, "invalid"],
      [{ status: 200 }, "invalid"],
      ["offline", "offline"],
    ];
    for (const [answer, problem] of cases) {
      const server = testServer();
      server.on("GET", "/sync/account/workspaces", answer);
      expect(await problemOf(listWorkspaces(client(server)))).toBe(problem);
    }
  });

  it("aborts a request in flight when its sign-in ends, and drops an answer that arrives after", async () => {
    const server = testServer();
    const held = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => held.promise);
    const signIn = new AbortController();
    const pending = listWorkspaces(client(server, { signal: signIn.signal }));
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    signIn.abort();
    expect(server.calls[0]!.signal.aborted).toBe(true);
    held.resolve({ status: 200, body: WORKSPACES });
    expect(await problemOf(pending)).toBe("cancelled");
  });

  it("streams a slow body past the header timeout when chunks keep arriving, and aborts a stalled body", async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      const bodyText = JSON.stringify(WORKSPACES);
      const third = Math.floor(bodyText.length / 3);
      const makeStream = (stallAfterFirst: boolean) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(bodyText.slice(0, third)));
            if (!stallAfterFirst) {
              setTimeout(() => {
                controller.enqueue(encoder.encode(bodyText.slice(third, third * 2)));
              }, 10_000);
              setTimeout(() => {
                controller.enqueue(encoder.encode(bodyText.slice(third * 2)));
                controller.close();
              }, 20_000);
            }
          },
        });

      const slowClient = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async () => new Response(makeStream(false), { status: 200 }),
        signal: new AbortController().signal,
      });
      const reading = listWorkspaces(slowClient);
      await vi.advanceTimersByTimeAsync(20_100);
      await expect(reading).resolves.toHaveLength(1);

      const stalledClient = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async () => new Response(makeStream(true), { status: 200 }),
        signal: new AbortController().signal,
      });
      const stalled = problemOf(listWorkspaces(stalledClient));
      await vi.advanceTimersByTimeAsync(15_100);
      expect(await stalled).toBe("offline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a file upload whose answer stalls, at its own time limit or the default", async () => {
    vi.useFakeTimers();
    try {
      const c = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async () => {
          throw new Error("an upload goes natively, not through fetch");
        },
        signal: new AbortController().signal,
      });
      const seen: AbortSignal[] = [];
      const stalled = {
        upload: (_url: string, options: { readonly signal: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            seen.push(options.signal);
            options.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      };
      const headers = { "content-type": "application/octet-stream" };

      let settled = false;
      const bounded = problemOf(
        c.uploadFile("/sync/ws-1/ops/collectionAttachmentUpload", (v) => v, stalled, headers, {
          timeoutMs: 75_000,
        }),
      ).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(74_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await bounded).toBe("offline");
      expect(seen[0]?.aborted).toBe(true);

      const byDefault = problemOf(
        c.uploadFile("/sync/ws-1/ops/collectionAttachmentUpload", (v) => v, stalled, headers),
      );
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await byDefault).toBe("offline");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reads of the relay's copy", () => {
  function setup() {
    const server = testServer();
    const signIn = new AbortController();
    const c = client(server, { signal: signIn.signal });
    const sent = () => server.calls.map((call) => call.path.slice(1));
    const send = (name: string, options: object, answer: Answer | (() => Promise<Answer>)) => {
      server.on("POST", `/${name}`, answer);
      return c.send("POST", `/${name}`, () => true, {}, options);
    };
    const hung = () => new Promise<Answer>(() => {});
    const read = (name: string, order: number, signal?: AbortSignal, answer = hung) =>
      send(name, { turn: { order }, signal }, answer).catch((error: ServerError) => error.problem);
    const fill = () => {
      for (let n = 0; n < COPY_READS_AT_ONCE; n += 1) void read(`held-${n}`, 0);
    };
    return { c, signIn, sent, send, hung, read, fill };
  }
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("that hang hold up the next for a moment, which doesn't count toward its timeout, and nothing else", async () => {
    const { sent, send, hung, read, fill } = setup();
    fill();
    await vi.advanceTimersByTimeAsync(0);
    let problem: unknown = null;
    void read("next", 1).then((found) => (problem = found));
    void send("write", {}, hung).catch(() => {});
    await vi.advanceTimersByTimeAsync(COPY_READ_HOLDS_MS - 1);
    expect(sent()).toHaveLength(COPY_READS_AT_ONCE + 1);
    expect(sent()).toContain("write");
    await vi.advanceTimersByTimeAsync(1);
    expect(sent().at(-1)).toBe("next");
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(problem).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(problem).toBe("offline");
  });

  it("that answer after their place expired free nobody else's", async () => {
    const { sent, read, fill } = setup();
    const late = deferred<Answer>();
    void read("late", 2, undefined, () => late.promise);
    for (let n = 1; n < COPY_READS_AT_ONCE; n += 1) void read(`first-${n}`, 2);
    fill();
    await vi.advanceTimersByTimeAsync(COPY_READ_HOLDS_MS);
    expect(sent()).toHaveLength(2 * COPY_READS_AT_ONCE);
    void read("next", 1);
    late.resolve({ status: 200, body: {} });
    await vi.advanceTimersByTimeAsync(COPY_READ_HOLDS_MS - 1);
    expect(sent()).not.toContain("next");
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toContain("next");
  });

  it("don't count a long wait for their turn as a slow link", async () => {
    const { c, sent, send, read } = setup();
    for (let n = 0; n < 6 * COPY_READS_AT_ONCE; n += 1) void read(`held-${n}`, 1);
    const last = send("last", { turn: { order: 0 } }, { status: 200, body: {} });
    await vi.advanceTimersByTimeAsync(2500);
    expect(sent()).not.toContain("last");
    await vi.advanceTimersByTimeAsync(COPY_READ_HOLDS_MS);
    await last;
    expect(c.slowLink?.()).toBe(false);
  });

  it("wait for a place when the relay's are full of this phone's own, the newest first, and fail once none is out", async () => {
    const { sent, send } = setup();
    // The relay opens its copy: four reads wait there, and it refuses any other at once.
    const opens = Array.from({ length: COPY_READS_AT_ONCE }, () => deferred<Answer>());
    opens.forEach((open, n) => void send(`open-${n}`, { turn: { order: 0 } }, () => open.promise));
    await vi.advanceTimersByTimeAsync(COPY_READ_HOLDS_MS);
    const FULL: Answer = { status: 503, body: { ok: false, code: "server_busy" } };
    let full = true;
    const later: Record<string, unknown> = {};
    const answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return full ? FULL : { status: 200, body: {} };
    };
    for (const [name, order] of [
      ["under", 1],
      ["tapped", 2],
    ] as const)
      void send(name, { turn: { order } }, answer).then(
        () => (later[name] = "shown"),
        (error: ServerError) => (later[name] = error.problem),
      );
    await vi.advanceTimersByTimeAsync(9_000);
    expect(later).toEqual({});
    // Neither sends the other again: each went at once, then after 1 s and every 3 s.
    expect(sent().slice(4)).toHaveLength(2 * 4);
    full = false;
    const before = sent().length;
    opens[0]!.resolve({ status: 200, body: {} });
    await vi.advanceTimersByTimeAsync(100);
    expect(later).toEqual({ under: "shown", tapped: "shown" });
    expect(sent().slice(before)).toEqual(["tapped", "under"]);

    full = true;
    for (const open of opens) open.resolve({ status: 200, body: {} });
    await vi.advanceTimersByTimeAsync(0);
    const down = send("down", { turn: asked() }, FULL).catch((error: ServerError) => error.problem);
    await vi.advanceTimersByTimeAsync(0);
    expect(await down).toBe("server-busy");
  });

  it("go again once after a timeout if the server answered anything meanwhile, and fail at once if not", async () => {
    const { sent, send, read } = setup();
    let problem: unknown = null;
    const start = (name: string) => {
      problem = null;
      void read(name, 1).then((found) => (problem = found));
    };
    start("dead");
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(problem).toBe("offline");
    expect(sent()).toEqual(["dead"]);

    const other = () => send("other", {}, { status: 200, body: {} });
    await other();
    start("slow");
    await vi.advanceTimersByTimeAsync(1_000);
    await other();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(problem).toBeNull();
    await other();
    await vi.advanceTimersByTimeAsync(SLOW_REQUEST_TIMEOUT_MS);
    expect(problem).toBe("offline");
    expect(sent().filter((name) => name === "slow")).toHaveLength(2);
  });

  it("give their place up at once when cancelled, and are never sent once the sign-in ends", async () => {
    const { signIn, sent, read, fill } = setup();
    const closing = new AbortController();
    void read("closed", 1, closing.signal);
    fill();
    await vi.advanceTimersByTimeAsync(0);
    const left = new AbortController();
    const waiting = read("left", 0, left.signal);
    const unsent = read("unsent", 0);
    left.abort();
    expect(await waiting).toBe("cancelled");
    expect(sent()).toEqual(["closed", "held-0", "held-1", "held-2"]);
    closing.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(4)).toEqual(["held-3"]);
    signIn.abort();
    await vi.advanceTimersByTimeAsync(COPY_READ_HOLDS_MS);
    expect(await unsent).toBe("cancelled");
    expect(sent()).toHaveLength(5);
  });

  it("all get their turn while newer screens keep reading", async () => {
    const { sent, send, read } = setup();
    let busy = true;
    const slowly = () =>
      new Promise<Answer>((done) => setTimeout(() => done({ status: 200, body: {} }), 200));
    const again = async (name: string) => {
      while (busy) await send(name, { turn: asked() }, slowly);
    };
    void read("oldest", 0);
    for (let n = 0; n < 2 * COPY_READS_AT_ONCE; n += 1) void again(`top-${n}`);
    await vi.advanceTimersByTimeAsync(2 * COPY_READ_HOLDS_MS);
    busy = false;
    expect(sent()).toContain("oldest");
  });
});

describe("request generations", () => {
  it("lets only the latest of results that replace each other land", () => {
    const requests = requestGenerations();
    const first = requests.next();
    const second = requests.next();
    expect(requests.isLatest(first)).toBe(false);
    expect(requests.isLatest(second)).toBe(true);
  });
});
