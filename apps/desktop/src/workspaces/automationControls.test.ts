import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createAutomationControls } from "./automationControls";

const source =
  "version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Ready\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function fixture(writable = true) {
  let text = source;
  const write = vi.fn(async (_path: string, next: string, base: string) => {
    if (base !== hash(text)) return { status: "conflict" as const };
    text = next;
    return { status: "written" as const, sync: "pending" as const };
  });
  const controls = createAutomationControls({
    resolve: async () => ({
      content: { text, contentHash: hash(text), truncated: false },
      canSwitch: writable,
      delivery: {
        contentHash: hash(text),
        state: "pending",
      },
    }),
    write,
  });
  return {
    controls,
    write,
    input: {
      automation: "stamp",
      enabled: false,
      expectedContentHash: hash(source),
      reformat: true,
      submitId: "switch-1",
    },
  };
}
it("refuses a concurrent toggle from a stale base", async () => {
  const f = fixture();
  await f.controls.switch("Tasks", f.input);
  await expect(
    f.controls.switch("Tasks", { ...f.input, enabled: true, submitId: "switch-2" }),
  ).resolves.toEqual({ status: "conflict" });
  expect(f.write).toHaveBeenCalledTimes(1);
});
it("keeps View, Comment and version controls read-only", async () => {
  const f = fixture(false);
  await expect(f.controls.list("Tasks")).resolves.toMatchObject({ canSwitch: false });
  await expect(f.controls.switch("Tasks", f.input)).resolves.toMatchObject({
    status: "unavailable",
  });
  expect(f.write).not.toHaveBeenCalled();
});
