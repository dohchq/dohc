import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ToolContext } from "./tools";

export async function connectInMemory(ctx: ToolContext, name: string, version = "1") {
  const { createDohcMcpServer } = await import("./server");
  const server = createDohcMcpServer(ctx);
  const client = new Client({ name, version });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  };
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
