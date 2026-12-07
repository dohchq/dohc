import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env.DOHC_RUN_ID;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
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

  it("routes all opt-in direct message tools and confines attachment paths to the served workspace", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-mcp-dm-"));
    tempDirs.push(workspaceRoot);
    await mkdir(join(workspaceRoot, "photos"), { recursive: true });
    await writeFile(join(workspaceRoot, "photos", "photo.png"), new Uint8Array([1, 2, 3]));
    await writeFile(join(workspaceRoot, ".env"), "SECRET=1\n");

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
          outPath: join(workspaceRoot, "downloads", "file.pdf"),
          byteLength: 100,
          mimeType: "application/pdf",
        };
      if (req.verb === "directMarkRead") return { ok: true, conversationId: "conv_1", seq: 4 };
      throw new Error(`unexpected ${req.verb}`);
    });

    const server = createDohcMcpServer({
      root: workspaceRoot,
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
        arguments: { conversationId: "conv_1", files: ["photos/photo.png"] },
      });
      expect(sendFilesRes.isError).toBeFalsy();

      const dlRes = await client.callTool({
        name: "dohc_download_direct_attachment",
        arguments: {
          conversationId: "conv_1",
          attachmentId: "att_1",
          outPath: "downloads/file.pdf",
        },
      });
      expect(dlRes.isError).toBeFalsy();

      // Security: absolute paths, traversal, secret files, and live documents are refused before transport.
      for (const badFile of ["/etc/passwd", "../outside.txt", ".env", ".dohc/state.json"]) {
        const refused = await client.callTool({
          name: "dohc_send_direct_message",
          arguments: { conversationId: "conv_1", files: [badFile] },
        });
        expect(refused.isError).toBe(true);
      }
      for (const badOut of [
        "/tmp/escape.pdf",
        "../outside.pdf",
        ".env",
        ".dohc/config.json",
        "notes.md",
      ]) {
        const refused = await client.callTool({
          name: "dohc_download_direct_attachment",
          arguments: { conversationId: "conv_1", attachmentId: "att_1", outPath: badOut },
        });
        expect(refused.isError).toBe(true);
      }

      const emptyRes = await client.callTool({
        name: "dohc_send_direct_message",
        arguments: { conversationId: "conv_1" },
      });
      expect(emptyRes.isError).toBe(true);

      const conflictRes = await client.callTool({
        name: "dohc_send_direct_message",
        arguments: {
          conversationId: "conv_1",
          files: ["photos/photo.png"],
          messageId: "m_conflict",
        },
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
