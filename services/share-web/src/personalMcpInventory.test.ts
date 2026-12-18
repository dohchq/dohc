import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { servePersonalMcp } from "./personalMcp";
import personalTools from "./personalMcpTools.main.json";
import { selfHostLiveProfile } from "../../sync-relay/src/selfHostLiveProfile";

type Tool = { name: string; inputSchema: unknown; annotations?: unknown };

const unexpected = () => {
  throw new Error("Unexpected inventory call.");
};

// Exercises the personal server's registration and HTTP transport. No tool
// runs: the only relay answer is the reach check that starts each request.
// The main inventory is a server that edits documents live.
async function connected(live = true): Promise<Client> {
  const client = new Client({ name: "main-inventory", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://share.example.test/mcp/agent/w/trip"), {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const result = await servePersonalMcp(request, {
            signal: request.signal,
            deadlineAtMs: Date.now() + 30_000,
            admitLargeBody: () => () => {},
            ...(live
              ? {
                  live: {
                    client: { document: unexpected, ticket: unexpected, open: unexpected },
                    limits: selfHostLiveProfile().editor,
                  },
                }
              : {}),
            client: {
              call: async (action) => {
                if (action !== "workspaces")
                  throw new Error(`Unexpected inventory call: ${action}`);
                return Response.json({
                  ok: true,
                  agent: { agentId: "agent", name: "Helper", handle: "Helper" },
                  workspaces: [
                    {
                      workspaceId: "trip",
                      name: "Trip",
                      level: "view",
                      role: "owner",
                      dmChannelWireId: "dm",
                    },
                  ],
                });
              },
            },
          });
          if (!result) throw new Error("The reach check refused the inventory's token.");
          return new Response(result.body, { status: result.status, headers: result.headers });
        },
      }),
    );
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

async function advertisedPersonalTools(live = true): Promise<Tool[]> {
  const client = await connected(live);
  try {
    return (await client.listTools()).tools
      .map(({ name, inputSchema, annotations }) => ({ name, inputSchema, annotations }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
  }
}

const GUIDE_FILES = [
  "SKILL.md",
  "references/collections-and-datasets.md",
  "references/automations.md",
] as const;

it("preserves main personal agent MCP names and input schemas", async () => {
  // Every level sees every tool: reach is per workspace, so the relay refuses a post at View.
  expect(await advertisedPersonalTools()).toEqual(personalTools);
});

it("keeps the inlined guides the same as skills/dohc", async () => {
  const skills = new URL("../../../skills/dohc/", import.meta.url);
  const current = Object.fromEntries(
    GUIDE_FILES.map((file) => [file, readFileSync(new URL(file, skills), "utf8")]),
  );
  await expect(`${JSON.stringify(current, null, 2)}\n`).toMatchFileSnapshot(
    "./personalMcpGuides.json",
  );
});
