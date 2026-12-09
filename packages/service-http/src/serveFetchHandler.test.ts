import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import {
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAIN_TIMEOUT_HEADER, NO_BUFFER_COMPRESS_HEADER } from "./pipeResponseBody";
import { readBoundedJson } from "./readBoundedJson";
import {
  ClientClosedRequest,
  matchesIfNoneMatch,
  negotiateEncoding,
  precompressStaticAsset,
  serveFetchHandler,
  type ServeFetchHandlerOptions,
} from "./serveFetchHandler";

const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function serve(
  options: Partial<ServeFetchHandlerOptions> & Pick<ServeFetchHandlerOptions, "handler">,
): Promise<{ port: number; server: Server }> {
  const server = serveFetchHandler({
    maxBodyBytes: () => 1024 * 1024,
    oversized: () => Response.json({ ok: false, error: "too large" }, { status: 413 }),
    failure: () => Response.json({ ok: false, error: "failed" }, { status: 500 }),
    ...options,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no TCP port");
  return { port: address.port, server };
}

function firstChunk(response: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    response.once("data", (chunk: Buffer) => resolve(Buffer.from(chunk)));
    response.once("end", () => reject(new Error("ended without bytes")));
    response.once("error", reject);
  });
}

describe("serveFetchHandler", () => {
  it("bounds headers itself and leaves body receipt to the adapter or a streaming handler", async () => {
    const ordinary = await serve({ handler: async () => new Response(null) });
    const streaming = await serve({
      streamBody: () => true,
      handler: async () => new Response(null),
    });
    for (const { server } of [ordinary, streaming]) {
      expect(server.requestTimeout).toBe(0);
      expect(server.headersTimeout).toBe(60_000);
      // Caddy, the gateway in front, keeps an unused connection for 120 s. The server must outlast it.
      expect(server.keepAliveTimeout).toBeGreaterThan(120_000);
    }
  });

  it("answers on a connection that has waited longer between requests than Node's own limit", async () => {
    const { port } = await serve({ handler: async () => new Response("ok") });
    const socket = connect(port, "127.0.0.1");
    let answered = "";
    let closed = false;
    socket.setEncoding("utf8").on("data", (chunk: string) => (answered += chunk));
    socket.once("close", () => (closed = true));
    const answers = () => answered.match(/^HTTP\/1\.1 200/gmu)?.length ?? 0;
    const get = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
    socket.write(get);
    await vi.waitFor(() => expect(answers()).toBe(1));
    // Node closes a connection 6 s after its last request by default: 5 s, and 1 s it adds for the client.
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    expect(closed).toBe(false);
    socket.write(get);
    await vi.waitFor(() => expect(answers()).toBe(2));
    socket.destroy();
  }, 15_000);

  it("refuses an upload that does not arrive in time while its handler reads it", async () => {
    let readFailed = false;
    const handler = vi.fn(async (request: Request) => {
      await request.text().catch(() => {
        readFailed = true;
      });
      return new Response("ok");
    });
    const { port, server } = await serve({
      streamBody: (url) => url.pathname === "/import",
      handler,
      timedOut: (url) => new Response(null, { status: 408, headers: { "x-path": url.pathname } }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const arrived = new Promise<void>((resolve) => server.once("request", () => resolve()));
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(`http://127.0.0.1:${port}/ordinary`, { method: "POST" }, resolve);
      request.on("error", reject);
      request.write("unfinished");
    });
    await arrived;
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    const refused = await response;
    expect(refused.statusCode).toBe(408);
    expect(refused.headers.connection).toBe("close");
    expect(refused.headers["x-path"]).toBe("/ordinary");
    refused.resume();
    await vi.waitFor(() => expect(readFailed).toBe(true));
    // The connection lingers so the client can read the answer, then goes.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the receipt timer once the body has arrived", async () => {
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { port } = await serve({
      streamBody: () => false,
      handler: async (request) => {
        expect(await request.text()).toBe("complete");
        await new Promise<void>((resolve) => {
          finish = resolve;
          entered();
        });
        expect(request.signal.aborted).toBe(false);
        return new Response("ok");
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(`http://127.0.0.1:${port}/ordinary`, { method: "POST" }, resolve)
        .on("error", reject)
        .end("complete");
    });
    await started;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    finish();
    const completed = await response;
    expect(completed.statusCode).toBe(200);
    completed.resume();
  });

  it("leaves streaming receipt deadlines to the handler and aborts a disconnected upload", async () => {
    let entered!: () => void, aborted!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cancelled = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    let signal!: AbortSignal;
    const { port } = await serve({
      streamBody: () => true,
      handler: async (request) => {
        signal = request.signal;
        request.signal.addEventListener("abort", aborted, { once: true });
        const reader = request.body!.getReader();
        expect((await reader.read()).value?.byteLength).toBe(1);
        entered();
        try {
          await reader.read();
        } catch {
          /* Disconnect rejects the pending read. */
        }
        return new Response(null);
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const request = httpRequest(`http://127.0.0.1:${port}/import`, { method: "POST" });
    request.on("error", () => {});
    request.write("x");
    await started;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(360_000);
    expect(signal.aborted).toBe(false);
    request.destroy();
    await cancelled;
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("admits a streaming upload before its client finishes sending the body", async () => {
    const { port } = await serve({
      streamBody: () => true,
      handler: async () => new Response("not authorized", { status: 403 }),
    });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(`http://127.0.0.1:${port}/import`, { method: "POST" }, resolve);
      request.on("error", reject);
      request.write(Buffer.alloc(1));
      // No end: authentication must not wait for the rest of an archive.
    });
    expect(response.statusCode).toBe(403);
    response.resume();
  });

  it("answers a streamed route's GET without reading the upload it carries", async () => {
    let body: ReadableStream<Uint8Array> | null | undefined;
    const { port } = await serve({
      streamBody: () => true,
      handler: async (request) => {
        body = request.body;
        return new Response(null, { status: 405 });
      },
    });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(
        `http://127.0.0.1:${port}/import`,
        { method: "GET", headers: { "content-length": "1048576" } },
        resolve,
      );
      request.on("error", reject);
      request.write(Buffer.alloc(1));
      // No end: the answer must not wait for the rest of the upload.
    });
    expect(response.statusCode).toBe(405);
    expect(response.headers.connection).toBe("close");
    expect(body).toBeNull();
    response.resume();
  });

  it("streams uploads larger than its ordinary buffering cap with prepared headers", async () => {
    const { port } = await serve({
      streamBody: () => true,
      prepareHeaders: (headers) => headers.set("x-trusted", "server"),
      handler: async (request) => {
        expect(request.headers.get("x-trusted")).toBe("server");
        let bytes = 0;
        for await (const chunk of request.body!) bytes += chunk.byteLength;
        return Response.json({ bytes });
      },
    });
    const response = await fetch(`http://127.0.0.1:${port}/import`, {
      method: "POST",
      body: Buffer.alloc(2048),
    });
    expect(await response.json()).toEqual({ bytes: 2048 });
  });

  it("disposes an errored response returned after its client disconnected", async () => {
    let entered!: () => void, cancellationAwaited!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const completed = new Promise<void>((resolve) => {
      cancellationAwaited = resolve;
    });
    const { port } = await serve({
      handler: async (request) => {
        if (new URL(request.url).pathname === "/health") return Response.json({ ok: true });
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => resolve(), { once: true });
          entered();
        });
        const response = new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("retired response"));
            },
          }),
        );
        const cancel = response.body!.cancel.bind(response.body!);
        vi.spyOn(response.body!, "cancel").mockImplementation(
          () =>
            ({
              catch(onRejected: (error: Error) => void) {
                const cancelled = cancel().catch(onRejected);
                return {
                  then(resolve: () => void, reject: (error: unknown) => void) {
                    cancelled.then(() => {
                      cancellationAwaited();
                      resolve();
                    }, reject);
                  },
                };
              },
            }) as unknown as Promise<void>,
        );
        return response;
      },
    });
    const request = httpRequest(`http://127.0.0.1:${port}/park`);
    request.on("error", () => {});
    request.end();
    await started;
    request.destroy();
    await completed;
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ ok: true });
  });

  it("passes raw request and response bytes through untouched", async () => {
    const bytes = Uint8Array.from([0, 1, 2, 253, 254, 255, 128, 200]);
    let received: Uint8Array | undefined;
    const { port } = await serve({
      handler: async (request) => {
        received = new Uint8Array(await request.arrayBuffer());
        return new Response(Buffer.from(received), {
          headers: { "x-echo": "1", [DRAIN_TIMEOUT_HEADER]: "1" },
        });
      },
    });
    const response = await fetch(`http://127.0.0.1:${port}/blob`, { method: "PUT", body: bytes });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-echo")).toBe("1");
    expect(
      response.headers.has(DRAIN_TIMEOUT_HEADER),
      "the drain timeout stays on the server",
    ).toBe(false);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(received).toEqual(bytes);
  });

  it("streams headers and the first chunk before the body completes", async () => {
    let finish: (() => void) | undefined;
    const { port } = await serve({
      handler: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(1024).fill(0x61));
              finish = () => {
                controller.enqueue(new Uint8Array(1024).fill(0x62));
                controller.close();
              };
            },
          }),
          { headers: { "content-type": "application/octet-stream" } },
        ),
    });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(`http://127.0.0.1:${port}/stream`, resolve).once("error", reject).end();
    });
    const chunk = await firstChunk(response);
    expect(response.statusCode).toBe(200);
    expect(response.complete).toBe(false);
    expect(chunk.every((byte) => byte === 0x61)).toBe(true);
    const rest: Buffer[] = [];
    const ended = new Promise<void>((resolve) => response.once("end", resolve));
    response.on("data", (data: Buffer) => rest.push(Buffer.from(data)));
    finish!();
    await ended;
    expect(Buffer.concat(rest).every((byte) => byte === 0x62)).toBe(true);
  });

  it("cancels the source stream when the client disconnects mid-body", async () => {
    let cancelled = false;
    const { port } = await serve({
      handler: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(1024).fill(1));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(`http://127.0.0.1:${port}/stream`, resolve).once("error", reject).end();
    });
    await firstChunk(response);
    response.destroy();
    await new Promise<void>((resolve) => {
      const poll = (): void => {
        if (cancelled) resolve();
        else setTimeout(poll, 5);
      };
      poll();
    });
    expect(cancelled).toBe(true);
  });

  it("aborts the request signal when the client disconnects", async () => {
    let signal: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const { port } = await serve({
      handler: (request) => {
        signal = request.signal;
        return new Promise<Response>((resolve) => {
          release = () => resolve(new Response("late"));
          request.signal.addEventListener("abort", () =>
            resolve(new Response(null, { status: 499 })),
          );
        });
      },
    });
    const socket = connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("GET /park HTTP/1.1\r\nHost: test\r\n\r\n");
    await new Promise<void>((resolve) => {
      const poll = (): void => (signal ? resolve() : void setTimeout(poll, 5));
      poll();
    });
    socket.destroy();
    await new Promise<void>((resolve) => {
      const poll = (): void => (signal!.aborted ? resolve() : void setTimeout(poll, 5));
      poll();
    });
    expect(signal!.reason).toBeInstanceOf(ClientClosedRequest);
    release?.();
  });

  it("aborts without the client's reason when the server closes its own connections at shutdown", async () => {
    let signal: AbortSignal | undefined;
    const { port, server } = await serve({
      handler: (request) => {
        signal = request.signal;
        return new Promise<Response>((resolve) => {
          request.signal.addEventListener("abort", () =>
            resolve(new Response(null, { status: 503 })),
          );
        });
      },
    });
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("GET /park HTTP/1.1\r\nHost: test\r\n\r\n");
    await new Promise<void>((resolve) => {
      const poll = (): void => (signal ? resolve() : void setTimeout(poll, 5));
      poll();
    });
    server.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      const poll = (): void => (signal!.aborted ? resolve() : void setTimeout(poll, 5));
      poll();
    });
    expect(signal!.reason).toMatchObject({ name: "AbortError" });
    expect(signal!.reason).not.toBeInstanceOf(ClientClosedRequest);
    socket.destroy();
  });

  it("refuses an upload as it crosses the cap and closes the socket", async () => {
    let readFailed = false;
    const { port } = await serve({
      maxBodyBytes: () => 96 * 1024,
      handler: async (request) => {
        await request.arrayBuffer().catch(() => {
          readFailed = true;
        });
        return new Response("ok");
      },
    });
    const socket = connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    const raw: Buffer[] = [];
    socket.on("data", (data: Buffer) => raw.push(Buffer.from(data)));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write("PUT /blob HTTP/1.1\r\nHost: test\r\nTransfer-Encoding: chunked\r\n\r\n");
    const chunk = Buffer.alloc(64 * 1024, "x");
    socket.write(`${chunk.length.toString(16)}\r\n`);
    socket.write(chunk);
    socket.write("\r\n");
    socket.write(`${chunk.length.toString(16)}\r\n`);
    socket.write(chunk);
    socket.write("\r\n");
    await closed;
    const text = Buffer.concat(raw).toString("utf8");
    expect(text).toMatch(/^HTTP\/1\.1 413/u);
    expect(text).toMatch(/\r\nconnection: close\r\n/iu);
    expect(text).toContain('{"ok":false,"error":"too large"}');
    expect(readFailed).toBe(true);
  });

  it("refuses an upload whose declared length is over the cap without running the handler", async () => {
    const handler = vi.fn(async () => new Response("ok"));
    const { port } = await serve({ maxBodyBytes: () => 1024, handler });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(
        `http://127.0.0.1:${port}/blob`,
        { method: "PUT", headers: { "content-length": "2048" } },
        resolve,
      );
      request.on("error", reject);
      request.write(Buffer.alloc(1));
    });
    expect(response.statusCode).toBe(413);
    expect(response.headers.connection).toBe("close");
    response.resume();
    expect(handler).not.toHaveBeenCalled();
  });

  it("runs a small body's handler only once the body has arrived, outside the budget", async () => {
    let entered = 0;
    const bodies: string[] = [];
    const sockets: IncomingMessage["socket"][] = [];
    const { port, server } = await serve({
      maxBodyBytes: () => 16 * 1024,
      bodiesInFlight: { maxBytes: 1, maxBytesPerCaller: 1, caller: () => "" },
      // A handler that takes a slot before it checks its caller.
      handler: async (request) => {
        entered++;
        bodies.push(await request.text());
        return new Response(null);
      },
    });
    server.on("connection", (socket) => sockets.push(socket));
    const head = ["POST /desktop-ready HTTP/1.1", "Host: test", "Content-Length: 4", "", ""].join(
      "\r\n",
    );
    const socket = connect(port, "127.0.0.1");
    const raw: Buffer[] = [];
    socket.on("data", (data: Buffer) => raw.push(Buffer.from(data)));
    socket.write(head + "ab");
    await vi.waitFor(() => expect(sockets[0]?.bytesRead).toBe(head.length + 2));
    expect(entered).toBe(0);
    socket.write("cd");
    await vi.waitFor(() => expect(Buffer.concat(raw).toString("utf8")).toMatch(/^HTTP\/1\.1 200/u));
    expect(bodies).toEqual(["abcd"]);
    socket.destroy();
  });

  it("gives a POST that frames no body a null body", async () => {
    const bodies: Array<ReadableStream<Uint8Array> | null> = [];
    const { port } = await serve({
      handler: async (request) => {
        bodies.push(request.body);
        return new Response(null);
      },
    });
    const response = await fetch(`http://127.0.0.1:${port}/handoff`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(bodies).toEqual([null]);
  });

  it("delivers the answer of a handler that stops reading at its own smaller limit", async () => {
    const { port } = await serve({
      handler: async (request) => {
        const reader = request.body!.getReader();
        await reader.read();
        await reader.cancel();
        return new Response(null, { status: 413 });
      },
    });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(`http://127.0.0.1:${port}/small`, { method: "POST" }, resolve);
      request.on("error", reject);
      request.end(Buffer.alloc(512 * 1024));
    });
    expect(response.statusCode).toBe(413);
    response.resume();
  });

  it("never reads the upload of a caller its handler refuses or keeps waiting", async () => {
    const uploads = 8;
    const size = 4 * 1024 * 1024;
    let admit!: () => void;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const sockets: IncomingMessage["socket"][] = [];
    const statuses: number[] = [];
    const { port, server } = await serve({
      maxBodyBytes: () => size,
      handler: async () => {
        await admission;
        return new Response(null, { status: 401 });
      },
    });
    server.on("request", (incoming: IncomingMessage) => sockets.push(incoming.socket));
    const payload = Buffer.alloc(size - 1);
    // Each client is still sending when it is refused, and must still read the refusal.
    const clients = Array.from({ length: uploads }, () => {
      const request = httpRequest(`http://127.0.0.1:${port}/log`, {
        method: "POST",
        headers: { "content-length": String(size) },
      });
      request.on("error", () => undefined);
      request.on("response", (response) => {
        statuses.push(response.statusCode ?? 0);
        response.resume();
      });
      request.write(payload);
      return request;
    });
    await vi.waitFor(() => expect(sockets).toHaveLength(uploads));
    // Give the clients time to push what the server will accept.
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    const readWhileWaiting = sockets.reduce((total, socket) => total + socket.bytesRead, 0);
    admit();
    await vi.waitFor(() => expect(statuses).toEqual(Array(uploads).fill(401)));
    await vi.waitFor(() => expect(sockets.every((socket) => socket.destroyed)).toBe(true), {
      timeout: 5_000,
    });
    for (const client of clients) client.destroy();
    // Each connection holds at most a stream window, not its upload.
    expect(readWhileWaiting).toBeLessThan(uploads * 512 * 1024);
  });

  it("keeps the bodies that handlers have read within the shared budget and each caller's share", async () => {
    const releases: Array<() => void> = [];
    const { port } = await serve({
      bodiesInFlight: {
        maxBytes: 96 * 1024,
        maxBytesPerCaller: 64 * 1024,
        caller: (headers) => headers.get("authorization") ?? "",
      },
      busy: () => Response.json({ ok: false, error: "busy" }, { status: 503 }),
      handler: async (request) => {
        const bytes = (await request.arrayBuffer()).byteLength;
        // Holding the answer keeps this body counted.
        await new Promise<void>((resolve) => releases.push(resolve));
        return Response.json({ bytes });
      },
    });
    const send = (caller: string) =>
      new Promise<IncomingMessage>((resolve, reject) => {
        httpRequest(
          `http://127.0.0.1:${port}/log`,
          { method: "POST", headers: { authorization: caller } },
          resolve,
        )
          .on("error", reject)
          .end(Buffer.alloc(48 * 1024));
      });
    const refused = async (pending: Promise<IncomingMessage>) => {
      const response = await pending;
      response.resume();
      return [response.statusCode, response.headers.connection];
    };
    const first = send("a");
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    // Past caller a's share, while the budget still has room.
    expect(await refused(send("a"))).toEqual([503, "keep-alive"]);
    const second = send("b");
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    // Past the budget, though caller c holds nothing.
    expect(await refused(send("c"))).toEqual([503, "keep-alive"]);
    releases[0]!();
    expect((await first).statusCode).toBe(200);
    (await first).resume();
    // Answering a releases its bytes for anyone.
    const third = send("c");
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[1]!();
    releases[2]!();
    expect((await second).statusCode).toBe(200);
    expect((await third).statusCode).toBe(200);
    (await second).resume();
    (await third).resume();
  });

  it("reads the rest of an upload it refuses as busy before answering, and keeps the connection", async () => {
    const releases: Array<() => void> = [];
    const { port } = await serve({
      bodiesInFlight: {
        maxBytes: 1024 * 1024,
        maxBytesPerCaller: 64 * 1024,
        caller: (headers) => headers.get("authorization") ?? "",
      },
      busy: () => Response.json({ ok: false, error: "busy" }, { status: 503 }),
      handler: async (request) => {
        if (request.method === "GET") return new Response("next");
        const bytes = (await request.arrayBuffer()).byteLength;
        await new Promise<void>((resolve) => releases.push(resolve));
        return Response.json({ bytes });
      },
    });
    // A client that reads nothing until it has sent the whole body, as the engine's does.
    const socket = connect(port, "127.0.0.1");
    let seen = "";
    socket.on("data", (chunk) => {
      seen += chunk.toString("latin1");
    });
    const errors: Error[] = [];
    socket.on("error", (error) => errors.push(error));
    const bytes = 512 * 1024;
    socket.write(
      `PUT /blob HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: a\r\ncontent-length: ${bytes}\r\n\r\n`,
    );
    await new Promise<void>((resolve) => socket.write(Buffer.alloc(bytes), () => resolve()));
    await vi.waitFor(() => expect(seen).toContain('"error":"busy"'));
    expect(seen.startsWith("HTTP/1.1 503 ")).toBe(true);
    expect(seen.toLowerCase()).not.toContain("connection: close");
    socket.write("GET /next HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    await vi.waitFor(() => expect(seen).toContain("next"));
    expect(errors).toEqual([]);
    socket.destroy();
    expect(releases).toHaveLength(0);
  });

  it("returns a timed-out upload's bytes to the budget as it refuses the upload", async () => {
    const received = new Map<string, number>();
    const { port, server } = await serve({
      bodiesInFlight: {
        maxBytes: 64 * 1024,
        maxBytesPerCaller: 64 * 1024,
        caller: (headers) => headers.get("authorization") ?? "",
      },
      busy: () => new Response(null, { status: 503 }),
      handler: async (request) => {
        const caller = request.headers.get("authorization") ?? "";
        const reader = request.body!.getReader();
        for (;;) {
          const read = await reader.read().catch(() => ({ done: true as const }));
          if (read.done) break;
          received.set(caller, (received.get(caller) ?? 0) + read.value.byteLength);
        }
        return new Response(null);
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const send = (caller: string, bytes: number, length = bytes) =>
      new Promise<IncomingMessage>((resolve, reject) => {
        const request = httpRequest(
          `http://127.0.0.1:${port}/log`,
          { method: "POST", headers: { authorization: caller, "content-length": String(length) } },
          resolve,
        );
        request.on("error", reject);
        request.write(Buffer.alloc(bytes));
        if (bytes === length) request.end();
      });
    const arrived = new Promise<void>((resolve) => server.once("request", () => resolve()));
    const stalled = send("a", 48 * 1024, 60 * 1024);
    await arrived;
    await vi.waitFor(() => expect(received.get("a")).toBe(48 * 1024));
    const busy = await send("b", 48 * 1024);
    expect(busy.statusCode).toBe(503);
    busy.resume();
    await vi.advanceTimersByTimeAsync(300_000);
    const timedOut = await stalled;
    expect(timedOut.statusCode).toBe(408);
    timedOut.resume();
    // Before the refused connection lingers out, and before any collection.
    const admitted = await send("b", 48 * 1024);
    expect(admitted.statusCode).toBe(200);
    admitted.resume();
  });

  it("answers a throwing handler with the failure response for its URL", async () => {
    const { port } = await serve({
      handler: async () => {
        throw new Error("boom");
      },
      failure: (url) =>
        Response.json({ ok: false, error: "failed", path: url.pathname }, { status: 500 }),
    });
    const response = await fetch(`http://127.0.0.1:${port}/x`);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('{"ok":false,"error":"failed","path":"/x"}');
  });

  it("forwards every set-cookie header separately and lets prepareHeaders stamp the client", async () => {
    let seen: string | null = null;
    const { port } = await serve({
      handler: async (request) => {
        seen = request.headers.get("x-client");
        const headers = new Headers();
        headers.append("set-cookie", "a=1");
        headers.append("set-cookie", "b=2");
        return new Response("ok", { headers });
      },
      prepareHeaders: (headers, incoming) => {
        headers.set("x-client", incoming.socket.remoteAddress ?? "unknown");
      },
    });
    const response = await fetch(`http://127.0.0.1:${port}/cookies`);
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(seen).toBe("127.0.0.1");
  });

  it("negotiates zstd/br/gzip on allowlisted 200 responses >= 512 B, weakens ETag, blocks Set-Cookie, and skips compressed magic bytes", async () => {
    const bigJson = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => `item-${i}`) });
    const smallJson = JSON.stringify({ ok: true });
    const midText = "x".repeat(600);
    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(2048, 0x41),
    ]);
    const gzBytes = gzipSync(Buffer.from("already compressed ".repeat(200)));
    const { port } = await serve({
      compress: (url) => url.pathname.startsWith("/ok"),
      handler: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/ok/big")
          return new Response(bigJson, { headers: { "content-type": "application/json" } });
        if (pathname === "/ok/small")
          return new Response(smallJson, { headers: { "content-type": "application/json" } });
        if (pathname === "/ok/mid")
          return new Response(midText, { headers: { "content-type": "application/javascript" } });
        if (pathname === "/ok/svg")
          return new Response(`<svg>${"<g/>".repeat(200)}</svg>`, {
            headers: { "content-type": "image/svg+xml" },
          });
        if (pathname === "/ok/etag")
          return new Response(bigJson, {
            headers: { "content-type": "application/json", etag: '"v1"' },
          });
        if (pathname === "/ok/weak-etag")
          return new Response(bigJson, {
            headers: { "content-type": "application/json", etag: 'W/"v2"' },
          });
        if (pathname === "/ok/cookie")
          return new Response(bigJson, {
            headers: { "content-type": "application/json", "set-cookie": "sid=secret; HttpOnly" },
          });
        if (pathname === "/ok/drain")
          return new Response(bigJson, {
            headers: { "content-type": "application/json", [DRAIN_TIMEOUT_HEADER]: "1" },
          });
        if (pathname === "/ok/no-buffer-compress")
          return new Response(bigJson, {
            headers: { "content-type": "application/json", [NO_BUFFER_COMPRESS_HEADER]: "1" },
          });
        if (pathname === "/ok/bin-text")
          return new Response(Buffer.from(bigJson), {
            headers: { "content-type": "application/octet-stream" },
          });
        if (pathname === "/ok/bin-png")
          return new Response(pngBytes, {
            headers: { "content-type": "application/octet-stream" },
          });
        if (pathname === "/ok/bin-gz")
          return new Response(gzBytes, {
            headers: { "content-type": "application/octet-stream" },
          });
        if (pathname === "/ok/huge") {
          const chunk = Buffer.from("a".repeat(1024 * 1024));
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < 5; i++) controller.enqueue(chunk);
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/plain" } });
        }
        return new Response(bigJson, { headers: { "content-type": "application/json" } });
      },
    });
    const rawGet = (path: string, acceptEncoding?: string) =>
      new Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }>(
        (resolve, reject) => {
          const req = httpRequest(
            `http://127.0.0.1:${port}${path}`,
            { headers: acceptEncoding ? { "accept-encoding": acceptEncoding } : {} },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks),
                }),
              );
            },
          );
          req.on("error", reject);
          req.end();
        },
      );

    // Preference order: zstd > br > gzip
    const zstdRes = await rawGet("/ok/big", "gzip, br, zstd");
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers["content-encoding"]).toBe("zstd");
    expect(zstdRes.headers.vary).toContain("Accept-Encoding");
    expect(zstdRes.body.byteLength).toBeLessThan(Buffer.byteLength(bigJson));
    expect(zstdDecompressSync(zstdRes.body).toString("utf8")).toBe(bigJson);

    const brRes = await rawGet("/ok/big", "gzip, br");
    expect(brRes.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(brRes.body).toString("utf8")).toBe(bigJson);

    const gzRes = await rawGet("/ok/big", "gzip;q=1.0, br;q=0.5, zstd;q=0.1");
    expect(gzRes.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gzRes.body).toString("utf8")).toBe(bigJson);

    // Explicit q=0 disables an encoding even with wildcard
    const wildcardSkip = await rawGet("/ok/big", "zstd;q=0, *;q=0.5");
    expect(wildcardSkip.headers["content-encoding"]).toBe("br");

    const refused = await rawGet("/ok/big", "gzip;q=0");
    expect(refused.headers["content-encoding"]).toBeUndefined();
    expect(refused.headers.vary).toContain("Accept-Encoding");
    expect(refused.body.toString("utf8")).toBe(bigJson);

    // >= 512 B compresses, < 512 B stays raw
    const mid = await rawGet("/ok/mid", "gzip");
    expect(mid.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(mid.body).toString("utf8")).toBe(midText);

    const svg = await rawGet("/ok/svg", "br");
    expect(svg.headers["content-encoding"]).toBe("br");

    const small = await rawGet("/ok/small", "gzip");
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.body.toString("utf8")).toBe(smallJson);

    // Strong ETag weakened to W/"..." on compression, preserved raw when uncompressed, weak not doubled
    const etagCompressed = await rawGet("/ok/etag", "zstd");
    expect(etagCompressed.headers["content-encoding"]).toBe("zstd");
    expect(etagCompressed.headers.etag).toBe('W/"v1"');

    const etagRaw = await rawGet("/ok/etag");
    expect(etagRaw.headers["content-encoding"]).toBeUndefined();
    expect(etagRaw.headers.etag).toBe('"v1"');

    const weakEtag = await rawGet("/ok/weak-etag", "gzip");
    expect(weakEtag.headers["content-encoding"]).toBe("gzip");
    expect(weakEtag.headers.etag).toBe('W/"v2"');

    // BREACH gate: Set-Cookie responses are NEVER compressed
    const cookie = await rawGet("/ok/cookie", "zstd, br, gzip");
    expect(cookie.headers["content-encoding"]).toBeUndefined();
    expect(cookie.headers["set-cookie"]).toEqual(["sid=secret; HttpOnly"]);
    expect(cookie.body.toString("utf8")).toBe(bigJson);

    const drain = await rawGet("/ok/drain", "gzip");
    expect(drain.headers["content-encoding"]).toBeUndefined();

    const noBuf = await rawGet("/ok/no-buffer-compress", "zstd, br, gzip");
    expect(noBuf.headers["content-encoding"]).toBeUndefined();
    expect(noBuf.headers[NO_BUFFER_COMPRESS_HEADER]).toBeUndefined();
    expect(noBuf.body.toString("utf8")).toBe(bigJson);

    // application/octet-stream: text/JSON compresses; PNG/gzip magic headers stay raw
    const binText = await rawGet("/ok/bin-text", "zstd");
    expect(binText.headers["content-encoding"]).toBe("zstd");
    expect(zstdDecompressSync(binText.body).toString("utf8")).toBe(bigJson);

    const binPng = await rawGet("/ok/bin-png", "zstd, br, gzip");
    expect(binPng.headers["content-encoding"]).toBeUndefined();
    expect(binPng.body).toEqual(pngBytes);

    const binGz = await rawGet("/ok/bin-gz", "zstd, br, gzip");
    expect(binGz.headers["content-encoding"]).toBeUndefined();
    expect(binGz.body).toEqual(gzBytes);

    const blocked = await rawGet("/secret", "gzip");
    expect(blocked.headers["content-encoding"]).toBeUndefined();

    const huge = await rawGet("/ok/huge", "gzip");
    expect(huge.status).toBe(200);
    expect(huge.headers["content-encoding"]).toBeUndefined();
    expect(huge.body.byteLength).toBe(5 * 1024 * 1024);
  });

  it("parses Accept-Encoding quality values, compares weak ETags, and precompresses static assets", async () => {
    expect(negotiateEncoding(null)).toBeNull();
    expect(negotiateEncoding("identity")).toBeNull();
    expect(negotiateEncoding("*;q=0")).toBeNull();
    expect(negotiateEncoding("*")).toBe("zstd");
    expect(negotiateEncoding("x-gzip")).toBe("gzip");
    expect(negotiateEncoding("zstd;q=0, br;q=0, *")).toBe("gzip");
    expect(negotiateEncoding("gzip;q=0.8, br;q=0.9, zstd;q=0.7")).toBe("br");
    expect(negotiateEncoding("gzip;q=2.0")).toBeNull();

    expect(matchesIfNoneMatch(null, '"v1"')).toBe(false);
    expect(matchesIfNoneMatch("*", '"v1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"v1"', '"v1"')).toBe(true);
    expect(matchesIfNoneMatch('"v1"', 'W/"v1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"a,b", "v2"', '"a,b"')).toBe(true);
    expect(matchesIfNoneMatch('"v2"', '"v1"')).toBe(false);
    expect(matchesIfNoneMatch('w/"v1"', '"v1"')).toBe(false);

    const small = await precompressStaticAsset(Buffer.from("tiny"));
    expect(small).toEqual({});
    const big = Buffer.from("export const data = " + JSON.stringify("hello ".repeat(400)) + ";");
    const variants = await precompressStaticAsset(big);
    expect(zstdDecompressSync(variants.zstd!)).toEqual(big);
    expect(brotliDecompressSync(variants.br!)).toEqual(big);
    expect(gunzipSync(variants.gzip!)).toEqual(big);
  });

  it("lazily decompresses gzip/zstd request bodies, strips headers, blocks zip bombs, and rejects 415/400", async () => {
    let seenHeaders: { encoding: string | null; length: string | null } | undefined;
    let streamAuthCalls = 0;
    const { port } = await serve({
      decompressRequest: true,
      maxBodyBytes: (url) => (url.pathname === "/small" ? 32 * 1024 : 96 * 1024),
      streamBody: (url) => url.pathname.startsWith("/stream"),
      handler: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/stream/unauth") {
          streamAuthCalls += 1;
          return new Response("denied", { status: 401 });
        }
        seenHeaders = {
          encoding: request.headers.get("content-encoding"),
          length: request.headers.get("content-length"),
        };
        const text = await request.text();
        return Response.json({ length: Buffer.byteLength(text), sample: text.slice(0, 12) });
      },
    });

    const rawPost = (path: string, body: Buffer, headers: Record<string, string>) =>
      new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            `http://127.0.0.1:${port}${path}`,
            { method: "POST", headers: { "content-length": String(body.byteLength), ...headers } },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          req.on("error", reject);
          req.end(body);
        },
      );

    const payload = "hello-world-".repeat(200);
    for (const [enc, compressed] of [
      ["gzip", gzipSync(payload)],
      ["x-gzip", gzipSync(payload)],
      ["zstd", zstdCompressSync(payload)],
      ["identity", Buffer.from(payload)],
    ] as const) {
      seenHeaders = undefined;
      const res = await rawPost("/echo", compressed, { "content-encoding": enc });
      expect(res.status, enc).toBe(200);
      expect(res.headers["accept-encoding"]).toBe("gzip, zstd");
      expect(JSON.parse(res.body)).toEqual({
        length: Buffer.byteLength(payload),
        sample: "hello-world-",
      });
      if (enc !== "identity") {
        expect(seenHeaders).toEqual({ encoding: null, length: null });
      }
    }

    // Unknown or chained Content-Encoding -> 415 with Accept-Encoding advertised
    for (const bad of ["deflate", "br", "bogus", "gzip, zstd"]) {
      const res = await rawPost("/echo", Buffer.from("abc"), { "content-encoding": bad });
      expect(res.status, bad).toBe(415);
      expect(res.headers["accept-encoding"]).toBe("gzip, zstd");
    }

    // Corrupt compressed streams -> 400 cleanly (ordinary, readFirst, and streamBody)
    for (const [path, enc, junk] of [
      ["/echo", "gzip", Buffer.from("not-valid-gzip")],
      ["/echo", "gzip", gzipSync(payload).subarray(0, 10)],
      ["/small", "zstd", Buffer.from("not-valid-zstd")],
      ["/stream/ok", "gzip", Buffer.from("corrupt-stream")],
    ] as const) {
      const res = await rawPost(path, junk, { "content-encoding": enc });
      expect(res.status, `${path}:${enc}`).toBe(400);
    }

    // Zip bomb defense: small compressed payload expanding past maxBodyBytes -> 413 on BOTH readFirst and streamed!
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41));
    expect(bomb.byteLength).toBeLessThan(8 * 1024);
    const smallBomb = await rawPost("/small", bomb, { "content-encoding": "gzip" });
    expect(smallBomb.status).toBe(413);
    const streamedBomb = await rawPost("/echo", bomb, { "content-encoding": "gzip" });
    expect(streamedBomb.status).toBe(413);

    const zstdBomb = zstdCompressSync(Buffer.alloc(2 * 1024 * 1024, 0x42));
    expect(zstdBomb.byteLength).toBeLessThan(8 * 1024);
    const zstdBombRes = await rawPost("/echo", zstdBomb, { "content-encoding": "zstd" });
    expect(zstdBombRes.status).toBe(413);

    // Lazy auth-before-decompress on streamBody: corrupt gzip sent to unauth route returns 401, NOT 400!
    const unauth = await rawPost("/stream/unauth", Buffer.from("corrupt-gzip-bytes"), {
      "content-encoding": "gzip",
    });
    expect(unauth.status).toBe(401);
    expect(streamAuthCalls).toBe(1);
  });

  it("enforces bodiesInFlight budget and drains remaining compressed wire bytes on keep-alive", async () => {
    const { port } = await serve({
      decompressRequest: true,
      maxBodyBytes: () => 512 * 1024,
      bodiesInFlight: {
        maxBytes: 48 * 1024,
        maxBytesPerCaller: 48 * 1024,
        caller: (headers) => headers.get("authorization") ?? "",
      },
      busy: () => Response.json({ ok: false, error: "busy" }, { status: 503 }),
      handler: async (request) => {
        if (request.method === "GET") return new Response("alive");
        const bytes = await request.arrayBuffer();
        return Response.json({ bytes: bytes.byteLength });
      },
    });
    const gz = gzipSync(Buffer.alloc(128 * 1024, 0x61));
    const socket = connect(port, "127.0.0.1");
    let seen = "";
    socket.on("data", (c) => {
      seen += c.toString("latin1");
    });
    socket.write(
      `POST /log HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: a\r\ncontent-encoding: gzip\r\ncontent-length: ${gz.byteLength}\r\n\r\n`,
    );
    await new Promise<void>((resolve) => socket.write(gz, () => resolve()));
    await vi.waitFor(() => expect(seen).toContain('"error":"busy"'));
    expect(seen.startsWith("HTTP/1.1 503 ")).toBe(true);
    socket.write("GET /next HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    await vi.waitFor(() => expect(seen).toContain("alive"));
    socket.destroy();
  });

  it("settles bounded and streamBody compressed uploads immediately when the client disconnects mid-body", async () => {
    const outcomes = new Map<string, Promise<string>>();
    const resolvers = new Map<string, (outcome: string) => void>();
    const arm = (key: string) => {
      outcomes.set(
        key,
        new Promise<string>((resolve) => {
          resolvers.set(key, resolve);
        }),
      );
    };
    const { port } = await serve({
      decompressRequest: true,
      maxBodyBytes: () => 256 * 1024,
      streamBody: (url) => url.pathname.startsWith("/stream"),
      handler: async (request) => {
        const url = new URL(request.url);
        const key = url.searchParams.get("k")!;
        try {
          if (url.pathname.endsWith("/json")) {
            await readBoundedJson(request, 256 * 1024, request.signal);
          } else {
            await request.arrayBuffer();
          }
          resolvers.get(key)?.("resolved");
          return new Response("ok");
        } catch (err) {
          resolvers.get(key)?.(`rejected:${err instanceof Error ? err.message : String(err)}`);
          return new Response("err", { status: 499 });
        }
      },
    });

    const fullJson = JSON.stringify({ data: "chunk-payload-".repeat(200) });
    for (const [label, path, enc, compressed, halfClose] of [
      ["bounded-ab-gzip", "/bounded/ab", "gzip", gzipSync(fullJson), false],
      ["bounded-json-gzip", "/bounded/json", "gzip", gzipSync(fullJson), false],
      ["bounded-ab-zstd", "/bounded/ab", "zstd", zstdCompressSync(fullJson), false],
      ["stream-ab-gzip", "/stream/ab", "gzip", gzipSync(fullJson), false],
      ["stream-json-gzip", "/stream/json", "gzip", gzipSync(fullJson), false],
      ["stream-ab-zstd", "/stream/ab", "zstd", zstdCompressSync(fullJson), false],
      ["stream-halfclose-gzip", "/stream/ab", "gzip", gzipSync(fullJson), true],
    ] as const) {
      arm(label);
      const partial = compressed.subarray(0, Math.min(20, compressed.byteLength - 1));
      const socket = connect(port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      await new Promise<void>((resolve) => {
        socket.write(
          `POST ${path}?k=${label} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-encoding: ${enc}\r\ncontent-length: ${compressed.byteLength}\r\n\r\n`,
        );
        socket.write(partial, () => resolve());
      });
      if (halfClose) socket.end();
      else socket.destroy();

      const outcome = await Promise.race([
        outcomes.get(label)!,
        new Promise<string>((resolve) => setTimeout(() => resolve("HUNG"), 1_500)),
      ]);
      socket.destroy();
      expect(outcome, label).toMatch(/^rejected:/u);
    }
  });
});
