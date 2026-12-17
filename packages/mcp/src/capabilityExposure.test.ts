import { expect, it, vi } from "vitest";
import { advertisedCapabilityTools } from "./capabilityExposure.fixture";
import mainTools from "./toolsList.main.json";
import { parseArgs } from "./server";

it.each(["owner", "view", "comment", "edit"] as const)(
  "preserves main tools/list output for %s",
  async (level) => {
    // Hand-reviewed baseline. A PR that adds or changes an MCP tool edits this file directly;
    // the generator does not regenerate it and folded changes must not hide in delta files.
    const expected: { name: string; inputSchema: Record<string, unknown> }[] = structuredClone(
      mainTools[level],
    );
    // Hand-reviewed removals: desktop admission counts normalized UTF-8 bytes.
    for (const name of ["dohc_start_file_chat", "dohc_start_group_chat", "dohc_reply_to_chat"]) {
      const tool = expected.find((tool) => tool.name === name);
      if (!tool) continue;
      const schema = tool.inputSchema as { properties: { body: { maxLength?: number } } };
      expect(schema.properties.body).not.toHaveProperty("maxLength");
    }
    expect(await advertisedCapabilityTools(level === "owner" ? undefined : level)).toEqual(
      expected,
    );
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
