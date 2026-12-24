import { describe, expect, it } from "vitest";
import { parseAutomationsFile } from "./automations";
import { automationDefinitionList, serializeAutomationSwitch } from "./automationControls";

const hash = "a".repeat(64);
const source =
  "version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Ready\n        operation: records.edit\n";
const content = (text = source) => ({ text, contentHash: hash, truncated: false });
const input = {
  automation: "stamp",
  enabled: false,
  expectedContentHash: hash,
  reformat: true,
  submitId: "switch-1",
};

describe("file-backed automation controls", () => {
  it("switches exactly enabled, preserving pinned bindings and other definitions", async () => {
    const parsed = parseAutomationsFile(source);
    if (parsed.status !== "read") throw new Error("fixture");
    const written = await serializeAutomationSwitch(content(), input);
    if (written.status !== "prepared") throw new Error("fixture");
    const next = parseAutomationsFile(written.text);
    expect(next).toEqual({
      status: "read",
      entries: parsed.entries.map((entry) =>
        entry.status === "valid"
          ? { ...entry, automation: { ...entry.automation, enabled: false } }
          : entry,
      ),
    });
  });
  it("requires formatting consent and a matching base", async () => {
    await expect(
      serializeAutomationSwitch(content(`# Keep this comment\n${source}`), {
        ...input,
        reformat: false,
      }),
    ).resolves.toEqual({ status: "reformats" });
    await expect(
      serializeAutomationSwitch(content(), { ...input, expectedContentHash: "b".repeat(64) }),
    ).resolves.toEqual({ status: "conflict" });
  });
  it("refuses broken YAML and unreadable entries without dropping them", async () => {
    for (const text of ["version: [", `${source}  - id: broken\n    when: nonsense\n`]) {
      await expect(serializeAutomationSwitch(content(text), input)).resolves.toEqual({
        status: "unreadable",
      });
    }
  });
  it("keeps shared personal steps read-only", async () => {
    const personal =
      "version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - wake-agent: Check\n        person: user_ana\n";
    const file = content(personal);
    const listed = automationDefinitionList(file, true);
    expect(listed.file.status === "read" && listed.file.entries[0]?.canSwitch).toBe(false);
    await expect(serializeAutomationSwitch(file, input)).resolves.toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("personal step"),
    });
  });
});
