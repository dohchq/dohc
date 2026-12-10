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
import {
  ClientClosedRequest,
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
});
