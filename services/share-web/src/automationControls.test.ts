import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createSharedAutomationControls } from "./automationControls";

const source =
  "version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Ready\n        operation: records.edit\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const input = {
  automation: "stamp",
  enabled: false,
  expectedContentHash: hash(source),
  reformat: true,
  submitId: "switch-1",
};
function fixture(access: "view" | "comment" | "edit" = "edit", content = source) {
  const controls = createSharedAutomationControls({
    metadata: { access, effectiveSelector: { paths: ["Tasks"], versionId: null } },
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 60_000,
    request: async (path) => {
      if (path === "/api/view/current?collectionPath=Tasks")
        return Response.json({
          ok: true,
          files: [
            {
              path: "Tasks/automations.yaml",
              blobSha256: hash(content),
              contentKind: "text",
              automationSwitchable: true,
            },
          ],
        });
      if (path.startsWith("/api/view/blob/")) return new Response(content);
      if (path === "/api/view/collection-writes") {
        return Response.json({ ok: true, outcome: "accepted", submitId: input.submitId });
      }
      throw new Error(path);
    },
  });
  return { controls };
}
it.each(["view", "edit"] as const)(
  "lists shared definitions for %s and permits only Edit switches",
  async (access) => {
    const f = fixture(access);
    await expect(f.controls.list("Tasks")).resolves.toMatchObject({
      canSwitch: access === "edit",
      contentHash: hash(source),
      file: { status: "read" },
    });
    expect(await f.controls.list("Tasks")).not.toHaveProperty("history");
    await expect(f.controls.switch("Tasks", input)).resolves.toMatchObject({
      status: access === "edit" ? "written" : "unavailable",
    });
  },
);
