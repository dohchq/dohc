import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  advertisedCapabilityTools,
  PINNED_LEVELS,
  toolsAt,
  type PinnedTool,
} from "./capabilityExposure.fixture";
import mainTools from "./toolsList.main.json";
import { createDohcMcpServer, parseArgs } from "./server";

it.each(PINNED_LEVELS)("preserves main tools/list output for %s", async (level) => {
  // Hand-reviewed baseline, each tool once with the share levels that list it. A PR that adds
  // or changes a hand-written MCP tool edits this file directly, and `pnpm write:operation-pins`
  // writes the declared tools' entries. Folded changes must not hide in delta files.
  const expected = structuredClone(toolsAt(mainTools as PinnedTool[], level)) as {
    name: string;
    inputSchema: Record<string, unknown>;
  }[];
  // Hand-reviewed removals: desktop admission counts normalized UTF-8 bytes.
  for (const name of ["dohc_start_file_chat", "dohc_start_group_chat", "dohc_reply_to_chat"]) {
    const tool = expected.find((tool) => tool.name === name);
    if (!tool) continue;
    const schema = tool.inputSchema as { properties: { body: { maxLength?: number } } };
    expect(schema.properties.body).not.toHaveProperty("maxLength");
  }
  expect(await advertisedCapabilityTools(level === "owner" ? undefined : level)).toEqual(expected);
});

it("lists a UUID by its format alone, and still refuses a call with a bad one", async () => {
  const uuids: { format?: string; pattern?: string }[] = [];
  JSON.stringify(await advertisedCapabilityTools(), (_key, value) => {
    if (value?.format === "uuid") uuids.push(value);
    return value;
  });
  expect(uuids.length).toBeGreaterThan(0);
  expect(uuids.filter(({ pattern }) => pattern)).toEqual([]);

  const server = createDohcMcpServer({ root: "/w", home: "/h" });
  const client = new Client({ name: "bad-uuid", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  onTestFinished(() => server.close());
  const refused = await client.callTool({
    name: "dohc_remove_widget",
    arguments: { widgetId: "not-a-uuid", revision: "0".repeat(64) },
  });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain("Invalid UUID");
});

it("sends no one to the retired Live documents screen in tool descriptions", async () => {
  for (const tool of await advertisedCapabilityTools(undefined))
    expect(JSON.stringify(tool), tool.name).not.toMatch(/Live documents/);
});

it.each(["view", "comment", "edit"] as const)(
  "offers canvas reads at %s, and moving a widget only at Edit",
  async (level) => {
    const names = (await advertisedCapabilityTools(level)).map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["dohc_read_canvas", "dohc_list_canvases", "dohc_links_work"]),
    );
    for (const tool of ["dohc_place_widget", "dohc_remove_widget"])
      expect(names).not.toContain(tool);
    expect(names.includes("dohc_update_widget")).toBe(level === "edit");
  },
);

it("offers workspace setup only to the owner's own agents", async () => {
  const setup = [
    "dohc_read_automation_host",
    "dohc_use_server_for_automations",
    "dohc_list_incoming_webhooks",
    "dohc_list_workspace_secrets",
    "dohc_create_incoming_webhook",
    "dohc_update_incoming_webhook",
    "dohc_rotate_incoming_webhook",
    "dohc_delete_incoming_webhook",
  ];
  const names = async (level?: "view" | "comment" | "edit") =>
    (await advertisedCapabilityTools(level)).map((tool) => tool.name);
  expect(await names()).toEqual(expect.arrayContaining(setup));
  for (const level of ["view", "comment", "edit"] as const)
    expect((await names(level)).filter((name) => setup.includes(name))).toEqual([]);
});

it("ignores the retired --account-dms flag and offers no direct message tools", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const ctx = parseArgs(["--workspace", "/capability-snapshot", "--account-dms"]);
    expect(stderr).toHaveBeenCalledWith(
      "dohc-mcp: ignoring --account-dms; account direct messages were removed from dohc.\n",
    );
    expect(Object.keys(ctx)).not.toContain("accountDms");
  } finally {
    stderr.mockRestore();
  }
  const retired = [
    "dohc_list_direct_conversations",
    "dohc_read_direct_messages",
    "dohc_send_direct_message",
    "dohc_download_direct_attachment",
    "dohc_mark_direct_read",
  ];
  const names = (await advertisedCapabilityTools()).map((tool) => tool.name);
  expect(names.filter((name) => retired.includes(name))).toEqual([]);
});

it("keeps an MCP config that names an old Inbox tool working under its new name", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const ctx = parseArgs(["--workspace", "/capability-snapshot", "--tool", "dohc_inbox_add"]);
    expect(stderr).toHaveBeenCalledWith(
      "dohc-mcp: --tool dohc_inbox_add is now --tool dohc_incoming_add; using that.\n",
    );
    expect([...(ctx.tools ?? [])]).toEqual(["dohc_incoming_add"]);
  } finally {
    stderr.mockRestore();
  }
});
