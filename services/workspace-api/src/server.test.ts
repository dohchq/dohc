import { once } from "node:events";
import type { Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceServer, REQUEST_TIMEOUTS } from "./server";

// Short limits, checked often, so a stalled connection closes within the test.
// The idle limit is the longest, so it never closes a connection before a 408.
const SHORT = { headersMs: 100, requestMs: 200, checkEveryMs: 10, idleMs: 300 };

let server: Server | undefined;
const clients: Socket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function listen(
  timeouts = REQUEST_TIMEOUTS,
  handle = async (request: Request) => new Response(`read ${(await request.text()).length}`),
): Promise<number> {
  server = createWorkspaceServer(handle, new Set(), timeouts);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server!.address() as AddressInfo).port;
}

async function open(port: number): Promise<{ client: Socket; socket: Socket }> {
  const accepted = once(server!, "connection");
  const client = connect(port, "127.0.0.1");
  clients.push(client);
  client.on("error", () => undefined);
  const [socket] = (await accepted) as [Socket];
  return { client, socket };
}

function exchange(port: number, text: string): Promise<{ reply: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = connect(port, "127.0.0.1");
    let reply = "";
    socket.on("data", (chunk) => (reply += chunk.toString("latin1")));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve({ reply, ms: Date.now() - started }));
    socket.write(text);
  });
}

describe("workspace server", () => {
  it("answers 408 and closes a connection that stops sending its headers", async () => {
    const port = await listen(SHORT);
    const { reply, ms } = await exchange(
      port,
      "GET /health HTTP/1.1\r\nHost: api.example.test\r\n",
    );
    expect(reply).toMatch(/^HTTP\/1\.1 408 /);
    // Node checks its limits every 30 s by default, so this fails if the check interval isn't set.
    expect(ms).toBeLessThan(5_000);
  });

  it("answers 408 and closes a connection that stops sending its body", async () => {
    const port = await listen(SHORT);
    const { reply, ms } = await exchange(
      port,
      'POST /api/auth/sign-in/email HTTP/1.1\r\nHost: api.example.test\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{"a"',
    );
    expect(reply).toMatch(/^HTTP\/1\.1 408 /);
    expect(ms).toBeLessThan(5_000);
  });

  it("closes a connection when its answer stops moving for the idle limit", async () => {
    // An answer with no end, so it stops moving once the client stops reading.
    const port = await listen(
      SHORT,
      async () =>
        new Response(
          new ReadableStream({
            pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
          }),
        ),
    );
    const { client, socket } = await open(port);
    client.pause();
    const started = Date.now();
    client.write("GET / HTTP/1.1\r\nHost: api.example.test\r\n\r\n");
    await once(socket, "close");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  /** Answers a POST without reading its body, as the router does when it refuses one. */
  const refuse = async (request: Request) =>
    new Response(null, { status: request.method === "POST" ? 404 : 200 });

  /** Sends a form's headers, waits for the refusal, and returns what the server says and why it closes the connection. */
  async function refused(port: number, bytes: number) {
    const { client, socket } = await open(port);
    // Watched from the start, so a connection that closes early is still seen.
    const closed = new Promise<string | undefined>((resolve) => {
      let reason: string | undefined;
      socket.once("error", (error: NodeJS.ErrnoException) => (reason = error.code));
      socket.once("close", () => resolve(reason));
    });
    const said = { text: "" };
    client.on("data", (chunk) => (said.text += chunk.toString("latin1")));
    client.write(
      `POST /account/unknown HTTP/1.1\r\nHost: api.example.test\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${bytes}\r\n\r\n`,
    );
    await vi.waitFor(() => expect(said.text).toMatch(/^HTTP\/1\.1 404 /), 3_000);
    return { client, closed, said };
  }

  it.each([300, 48_000, 200_000])(
    "answers the next request on a connection whose %i-byte upload it refused unread",
    async (bytes) => {
      const { client, said } = await refused(await listen(REQUEST_TIMEOUTS, refuse), bytes);
      // The upload arrives in pieces, as a browser sends it.
      for (let left = bytes; left > 0; left -= 16_384) {
        client.write(Buffer.alloc(Math.min(left, 16_384), "a"));
        await delay(5);
      }
      client.write("GET /health HTTP/1.1\r\nHost: api.example.test\r\n\r\n");
      await vi.waitFor(() => expect(said.text).toContain("HTTP/1.1 200 "), 3_000);
    },
  );

  it("closes a connection that keeps sending an upload it refused, at the request limit", async () => {
    // The idle limit never applies here, because the upload keeps moving.
    const port = await listen({ ...SHORT, requestMs: 1_000 }, refuse);
    const { client, closed } = await refused(port, 1_000_000_000);
    const started = Date.now();
    const sending = setInterval(() => client.write(Buffer.alloc(16_384, "a")), 10);
    try {
      expect(await closed).toBe("ERR_HTTP_REQUEST_TIMEOUT");
    } finally {
      clearInterval(sending);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
