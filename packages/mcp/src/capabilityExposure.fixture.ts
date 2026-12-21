import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

export async function connectDesktopMcp({ command, args }: { command: string; args: string[] }) {
  const client = new Client({ name: "desktop-profile", version: "1" });
  // Unpackaged Unix hosts name the command on PATH. Use this checkout's prepared bundle.
  if (command === "dohc-mcp") {
    const entry = new URL("../../../apps/desktop/resources/cli-bin/dohc-mcp.mjs", import.meta.url);
    command = process.execPath;
    args = [fileURLToPath(entry), ...args];
  }
  await client.connect(new StdioClientTransport({ command, args }));
  return client;
}

// Test-only transport. Listing tools performs no workspace reads or writes.
export async function advertisedCapabilityTools(shareAccess?: "view" | "comment" | "edit") {
  const { createDohcMcpServer } = await import("./server");
  const server = createDohcMcpServer({
    root: "/capability-snapshot",
    home: "/capability-home",
    shareAccess,
  });
  const client = new Client({ name: "capability-snapshot", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return (await client.listTools()).tools.sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
    await server.close();
  }
}

export const PINNED_LEVELS = ["owner", "view", "comment", "edit"] as const;
export type PinnedLevel = (typeof PINNED_LEVELS)[number];
export type ListedTool = { readonly name: string } & Record<string, unknown>;
export type PinnedTool = { readonly levels: readonly PinnedLevel[] } & ListedTool;

// toolsList.main.json stores each tool once with the share levels that list
// it, and once per form when the levels list it differently.
export function toolsAt(pinned: readonly PinnedTool[], level: PinnedLevel): ListedTool[] {
  return pinned.flatMap(({ levels, ...tool }) => (levels.includes(level) ? [tool] : []));
}

// Folds each level's tools/list into the layout toolsList.main.json stores.
export function pinTools(
  byLevel: Readonly<Record<PinnedLevel, readonly ListedTool[]>>,
): PinnedTool[] {
  const pinned: { levels: PinnedLevel[]; tool: ListedTool }[] = [];
  for (const level of PINNED_LEVELS)
    for (const tool of byLevel[level]) {
      const same = pinned.find((entry) => isDeepStrictEqual(entry.tool, tool));
      if (same) same.levels.push(level);
      else pinned.push({ levels: [level], tool });
    }
  return pinned
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name))
    .map(({ levels, tool }) => ({ levels, ...tool }));
}
