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

  it("reports a 401 as the end of its sign-in", async () => {
    const server = testServer();
    server.on("GET", "/sync/account/workspaces", { status: 401 });
    const onSignedOut = vi.fn();
    await problemOf(listWorkspaces(client(server, { onSignedOut })));
    expect(onSignedOut).toHaveBeenCalledTimes(1);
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

describe("request generations", () => {
  it("lets only the latest of results that replace each other land", () => {
    const requests = requestGenerations();
    const first = requests.next();
    const second = requests.next();
    expect(requests.isLatest(first)).toBe(false);
    expect(requests.isLatest(second)).toBe(true);
  });
});
