import { expect, it } from "vitest";
import { advertisedCapabilityTools } from "./capabilityExposure.fixture";
import mainTools from "./toolsList.main.json";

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

it("omits opt-in direct message tools by default and exposes them only with --account-dms", async () => {
  const directTools = [
    "dohc_list_direct_conversations",
    "dohc_read_direct_messages",
    "dohc_send_direct_message",
    "dohc_download_direct_attachment",
    "dohc_mark_direct_read",
  ];
  for (const level of [undefined, "view", "comment", "edit"] as const) {
    const names = (await advertisedCapabilityTools(level)).map((tool) => tool.name);
    expect(names.filter((name) => directTools.includes(name))).toEqual([]);
  }
  const optedIn = (await advertisedCapabilityTools(undefined, { accountDms: true })).map(
    (tool) => tool.name,
  );
  expect(optedIn).toEqual(expect.arrayContaining(directTools));
  for (const level of ["view", "comment", "edit"] as const) {
    const shareOptIn = (await advertisedCapabilityTools(level, { accountDms: true })).map(
      (tool) => tool.name,
    );
    expect(shareOptIn.filter((name) => directTools.includes(name))).toEqual([]);
  }
  const runOptIn = (
    await advertisedCapabilityTools(undefined, { accountDms: true, runId: "run_1" })
  ).map((tool) => tool.name);
  expect(runOptIn.filter((name) => directTools.includes(name))).toEqual([]);
});
