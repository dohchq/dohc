import { describe, expect, it, vi } from "vitest";
import { listWorkspaces } from "./api";
import { createServerClient, requestGenerations, ServerError } from "./client";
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
  it("sends the Bearer token without cookies, and reads a checked answer", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", { status: 200, body: WORKSPACES });
    expect(await listWorkspaces(client(server))).toEqual([
      { workspaceId: "ws-1", name: "Trip", canOpen: true, showOnPhone: true, role: "owner" },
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

  it("reports a 401 as the end of its sign-in", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", { status: 401 });
    const onSignedOut = vi.fn();
    await problemOf(listWorkspaces(client(server, { onSignedOut })));
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it("reads no answer as offline after its timeout", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", () => new Promise<Answer>(() => {}));
    expect(await problemOf(listWorkspaces(client(server, { timeoutMs: 5 })))).toBe("offline");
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

  it("sends nothing once its sign-in has ended", async () => {
    const server = testServer();
    const signIn = new AbortController();
    signIn.abort();
    expect(await problemOf(listWorkspaces(client(server, { signal: signIn.signal })))).toBe(
      "cancelled",
    );
    expect(server.calls).toHaveLength(0);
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

  it("gives a 100 MiB download a minute and its bytes at 128 KiB/s while they keep arriving", async () => {
    vi.useFakeTimers();
    try {
      const byteLength = 100 * 1024 * 1024;
      const slowClient = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                setInterval(() => controller.enqueue(new Uint8Array(1)), 10_000);
              },
            }),
            { status: 200, headers: { "content-length": String(byteLength) } },
          ),
        signal: new AbortController().signal,
      });
      let settled = false;
      const reading = problemOf(
        slowClient.bytes(
          "POST",
          "/sync/ws-1/ops/collectionAttachmentRead",
          {},
          {
            timeoutMs: 60_000,
            maxBytes: byteLength,
            onChunk: async () => {},
          },
        ),
      ).finally(() => {
        settled = true;
      });
      const deadline = 60_000 + Math.ceil(byteLength / 131.072);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await reading).toBe("offline");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("aborts an upload whose JSON response body stalls after headers arrive", async () => {
    vi.useFakeTimers();
    try {
      const stalledStreamClient = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"attachment":'));
              },
            }),
            { status: 200 },
          ),
        signal: new AbortController().signal,
      });
      const stalledStream = problemOf(
        stalledStreamClient.upload(
          "/account/direct-messages/attachments",
          (value) => value,
          new Uint8Array([1, 2, 3]),
          { "content-type": "application/octet-stream" },
        ),
      );
      await vi.advanceTimersByTimeAsync(15_100);
      expect(await stalledStream).toBe("offline");

      const stalledJsonClient = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async (_url, init) => ({
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
            }),
        }),
        signal: new AbortController().signal,
      });
      const stalledJson = problemOf(
        stalledJsonClient.upload(
          "/account/direct-messages/attachments",
          (value) => value,
          new Uint8Array([1, 2, 3]),
          { "content-type": "application/octet-stream" },
        ),
      );
      await vi.advanceTimersByTimeAsync(60_100);
      expect(await stalledJson).toBe("offline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks slow links from non-held TTFB and ignores held long-polls", async () => {
    vi.useFakeTimers();
    try {
      let delayMs = 20_000;
      const seen: boolean[] = [];
      const c = createServerClient({
        origin: "https://dohc.example.com",
        token: "tok",
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return new Response(JSON.stringify(WORKSPACES), { status: 200 });
        },
        signal: new AbortController().signal,
      });
      c.onLinkChange?.(() => seen.push(c.slowLink?.() ?? false));

      // A 20 s held long-poll must never flip slowLink to true.
      const heldRead = c.send("GET", "/sync/w1/feed?hold=25000", (v) => v, undefined, {
        held: true,
        timeoutMs: 30_000,
      });
      await vi.advanceTimersByTimeAsync(20_100);
      await heldRead;
      expect(c.slowLink?.()).toBe(false);
      expect(seen).toEqual([]);

      // A 2.6 s non-held response flips slowLink on, and a fast response clears it.
      delayMs = 2600;
      const slowRead = listWorkspaces(c);
      await vi.advanceTimersByTimeAsync(2650);
      await slowRead;
      expect(c.slowLink?.()).toBe(true);
      expect(seen).toEqual([true]);

      delayMs = 50;
      const fastRead = listWorkspaces(c);
      await vi.advanceTimersByTimeAsync(60);
      await fastRead;
      expect(c.slowLink?.()).toBe(false);
      expect(seen).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends If-None-Match on getConditional, returns notModified on 304, and rejects unexpected 304", async () => {
    const server = testServer();
    server.on(
      "GET",
      "/sync/account/workspaces",
      { status: 200, body: WORKSPACES, headers: { etag: 'W/"abc"' } },
      { status: 304, headers: { etag: 'W/"abc"' } },
      { status: 304 },
    );
    const c = client(server);
    const first = await c.getConditional("/sync/account/workspaces", (v) => v);
    expect(first).toEqual({ notModified: false, value: WORKSPACES, etag: 'W/"abc"' });
    expect(server.calls[0]!.headers["if-none-match"]).toBeUndefined();

    const second = await c.getConditional("/sync/account/workspaces", (v) => v, {
      ifNoneMatch: 'W/"abc"',
    });
    expect(second).toEqual({ notModified: true, etag: 'W/"abc"' });
    expect(server.calls[1]!.headers["if-none-match"]).toBe('W/"abc"');

    // A 304 when no If-None-Match was sent must not be treated as notModified.
    expect(await problemOf(c.getConditional("/sync/account/workspaces", (v) => v))).toBe("refused");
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

  it("aborts superseded requests and honours parent abort and explicit abort", () => {
    const parent = new AbortController();
    const requests = requestGenerations(parent.signal);
    const first = requests.nextAbortable();
    let seenLatestInAbortListener: boolean | null = null;
    first.signal.addEventListener("abort", () => {
      seenLatestInAbortListener = requests.isLatest(first.id);
    });
    expect(first.signal.aborted).toBe(false);
    const second = requests.nextAbortable();
    expect(first.signal.aborted).toBe(true);
    expect(seenLatestInAbortListener).toBe(false);
    expect(requests.isLatest(first.id)).toBe(false);
    expect(second.signal.aborted).toBe(false);
    expect(requests.isLatest(second.id)).toBe(true);

    requests.abort();
    expect(second.signal.aborted).toBe(true);
    expect(requests.isLatest(second.id)).toBe(false);

    const third = requests.nextAbortable();
    expect(third.signal.aborted).toBe(false);
    let seenLatestOnParentAbort: boolean | null = null;
    third.signal.addEventListener("abort", () => {
      seenLatestOnParentAbort = requests.isLatest(third.id);
    });
    parent.abort();
    expect(third.signal.aborted).toBe(true);
    expect(seenLatestOnParentAbort).toBe(false);
    expect(requests.isLatest(third.id)).toBe(false);

    const afterParentAbort = requests.nextAbortable();
    expect(afterParentAbort.signal.aborted).toBe(true);
    expect(requests.isLatest(afterParentAbort.id)).toBe(false);
  });
});
