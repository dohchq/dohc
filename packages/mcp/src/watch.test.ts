import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDohcMcpServer } from "./server";
import { type ToolContext } from "./tools";

const connections: Array<{ client: Client; server: ReturnType<typeof createDohcMcpServer> }> = [];
async function connect(ctx: ToolContext) {
  const server = createDohcMcpServer(ctx);
  const client = new Client({ name: "test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  connections.push({ client, server });
  return { client, server };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(async () => {
  for (const { client, server } of connections.splice(0)) {
    await server.close();
    await client.close();
  }
});

describe("wait for messages", () => {
  it("refuses waits past the connection limit and releases the slots", async () => {
    const entered = deferred();
    const releases: Array<() => void> = [];
    const request: NonNullable<ToolContext["request"]> = async () =>
      releases.length === 4
        ? { messages: [], cursor: "next" }
        : new Promise((resolve) => {
            releases.push(() => resolve({ messages: [], cursor: "next" }));
            if (releases.length === 4) entered.resolve();
          });
    const { client } = await connect({ root: "/workspace", home: "/state", request });
    const pending = Array.from({ length: 4 }, () =>
      client.callTool({ name: "dohc_wait_for_messages", arguments: {} }),
    );
    await entered.promise;
    const refused = await client.callTool({ name: "dohc_wait_for_messages", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Too many"),
    });
    for (const release of releases) release();
    await Promise.all(pending);
    expect(
      (await client.callTool({ name: "dohc_wait_for_messages", arguments: {} })).isError,
    ).not.toBe(true);
  });

  it("passes a client's disconnect to the desktop socket as cancellation", async () => {
    const entered = deferred();
    const cancelled = deferred();
    const request: NonNullable<ToolContext["request"]> = async (_request, options) =>
      new Promise((_resolve, reject) => {
        options!.signal!.addEventListener(
          "abort",
          () => {
            cancelled.resolve();
            reject(new Error("cancelled"));
          },
          { once: true },
        );
        entered.resolve();
      });
    const { client } = await connect({ root: "/workspace", home: "/state", request });
    const pending = client
      .callTool({ name: "dohc_wait_for_messages", arguments: {} })
      .catch(() => undefined);
    await entered.promise;
    await client.close();
    await cancelled.promise;
    await pending;
  });
});

it("stops waiting for a merge's answer when the client cancels the call", async () => {
  const entered = deferred();
  const cancelled = deferred();
  const request: NonNullable<ToolContext["request"]> = (_request, options) =>
    new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => {
        cancelled.resolve();
        reject(new Error("cancelled"));
      });
      entered.resolve();
    });
  const { client } = await connect({ root: "/workspace", home: "/state", request });
  const call = new AbortController();
  const pending = client
    .callTool({ name: "dohc_merge_private_copy", arguments: { name: "work" } }, undefined, {
      signal: call.signal,
    })
    .catch(() => undefined);
  await entered.promise;
  call.abort();
  await cancelled.promise;
  await pending;
});
