import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { createDohcMcpServer } from "./server";
import type { ToolContext } from "./tools";

const UPDATE_TOOLS = ["dohc_check_for_update", "dohc_download_update", "dohc_restart_to_update"];
const ready = {
  status: "ready",
  message: "Update 1.2.4 is ready. Restart dohc to install it.",
  currentVersion: "1.2.3",
  channel: "nightly",
  version: "1.2.4",
};

async function withClient<T>(ctx: ToolContext, use: (client: Client) => Promise<T>): Promise<T> {
  const server = createDohcMcpServer(ctx);
  const client = new Client({ name: "desktop-update", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

it("offers the update tools to the owner only, and sends each as its socket verb", async () => {
  const request = vi.fn(async (sent: { verb: string }) =>
    sent.verb === "updateCheck"
      ? { ok: true, checked: true, state: ready }
      : sent.verb === "updateRestart"
        ? { ok: false, cancelled: true, reason: "A window went back.", state: ready }
        : { ok: true, state: ready },
  );
  const ctx = { root: "/workspace", home: "/home", request } as unknown as ToolContext;
  await withClient(ctx, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(UPDATE_TOOLS));
    const check = await client.callTool({ name: "dohc_check_for_update", arguments: {} });
    expect(check.isError).toBeFalsy();
    expect(
      check.structuredContent ?? JSON.parse((check.content as [{ text: string }])[0].text),
    ).toMatchObject({ checked: true, state: { currentVersion: "1.2.3", version: "1.2.4" } });
    const restart = await client.callTool({ name: "dohc_restart_to_update", arguments: {} });
    expect(restart.isError).toBe(true);
  });
  expect(request.mock.calls.map(([sent]) => sent.verb)).toEqual(["updateCheck", "updateRestart"]);

  for (const shareAccess of ["view", "comment", "edit"] as const) {
    const shared = vi.fn();
    await withClient(
      { root: "/workspace", home: "/home", shareAccess, request: shared } as ToolContext,
      async (client) => {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        for (const tool of UPDATE_TOOLS) {
          expect(names, shareAccess).not.toContain(tool);
          const outcome = await client
            .callTool({ name: tool, arguments: {} })
            .then((result) => result.isError === true)
            .catch(() => true);
          expect(outcome, `${shareAccess} ${tool}`).toBe(true);
        }
      },
    );
    expect(shared).not.toHaveBeenCalled();
  }
});
