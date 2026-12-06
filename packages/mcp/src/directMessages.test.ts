import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDohcMcpServer, parseArgs } from "./server";
import type { CliRequestWithoutToken } from "@dohc/cli/protocol";

const DIRECT_TOOLS = [
  "dohc_list_direct_conversations",
  "dohc_read_direct_messages",
  "dohc_send_direct_message",
  "dohc_download_direct_attachment",
  "dohc_mark_direct_read",
] as const;

afterEach(() => {
  delete process.env.DOHC_RUN_ID;
});

describe("MCP opt-in account direct message tools", () => {
  it("refuses --account-dms when combined with --share-access or DOHC_RUN_ID", () => {
    expect(() => parseArgs(["--account-dms", "--share-access", "edit"])).toThrow(
      /--account-dms.*--share-access/,
    );
    expect(() => parseArgs(["--account-dms", "--share-access", "view"])).toThrow(
      /--account-dms.*--share-access/,
    );
    process.env.DOHC_RUN_ID = "run_123";
    expect(() => parseArgs(["--account-dms"])).toThrow(/--account-dms.*agent run/);
    delete process.env.DOHC_RUN_ID;
    expect(parseArgs(["--account-dms"]).accountDms).toBe(true);
  });

  it("routes all four opt-in direct message tools to the desktop CLI socket", async () => {
    const calls: CliRequestWithoutToken[] = [];
    const request = vi.fn(async (req: CliRequestWithoutToken) => {
      calls.push(req);
      if (req.verb === "directList") return { ok: true, viewerId: "ann", conversations: [] };
      if (req.verb === "directRead")
        return { ok: true, conversationId: "conv_1", messages: [], more: false };
      if (req.verb === "directSend") return { ok: true, conversationId: "conv_1", seq: 4 };
      if (req.verb === "directAttachment")
        return {
          ok: true,
          conversationId: "conv_1",
          attachmentId: "att_1",
          outPath: "/tmp/file.pdf",
          byteLength: 100,
          mimeType: "application/pdf",
        };
      if (req.verb === "directMarkRead") return { ok: true, conversationId: "conv_1", seq: 4 };
      throw new Error(`unexpected ${req.verb}`);
    });

    const server = createDohcMcpServer({
      root: "/workspace",
      home: "/home",
      accountDms: true,
      request,
    });
    const client = new Client({ name: "dm-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of DIRECT_TOOLS) expect(listed).toContain(name);

      const listRes = await client.callTool({
        name: "dohc_list_direct_conversations",
        arguments: {},
      });
      expect(listRes.isError).toBeFalsy();

      const readRes = await client.callTool({
        name: "dohc_read_direct_messages",
        arguments: { conversationId: "conv_1", before: 10, limit: 20 },
      });
      expect(readRes.isError).toBeFalsy();

      const sendRes = await client.callTool({
        name: "dohc_send_direct_message",
        arguments: { conversationId: "conv_1", body: "Hello from MCP", messageId: "m_mcp_1" },
      });
      expect(sendRes.isError).toBeFalsy();

      const sendFilesRes = await client.callTool({
        name: "dohc_send_direct_message",
        arguments: { conversationId: "conv_1", files: ["/tmp/photo.png"] },
      });
      expect(sendFilesRes.isError).toBeFalsy();

      const dlRes = await client.callTool({
        name: "dohc_download_direct_attachment",
        arguments: { conversationId: "conv_1", attachmentId: "att_1", outPath: "/tmp/file.pdf" },
      });
      expect(dlRes.isError).toBeFalsy();

      const emptyRes = await client.callTool({
        name: "dohc_send_direct_message",
        arguments: { conversationId: "conv_1" },
      });
      expect(emptyRes.isError).toBe(true);

      const conflictRes = await client.callTool({
        name: "dohc_send_direct_message",
        arguments: { conversationId: "conv_1", files: ["/tmp/photo.png"], messageId: "m_conflict" },
      });
      expect(conflictRes.isError).toBe(true);

      const markRes = await client.callTool({
        name: "dohc_mark_direct_read",
        arguments: { conversationId: "conv_1", seq: 4 },
      });
      expect(markRes.isError).toBeFalsy();

      expect(calls.map((c) => c.verb)).toEqual([
        "directList",
        "directRead",
        "directSend",
        "directSend",
        "directAttachment",
        "directMarkRead",
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
