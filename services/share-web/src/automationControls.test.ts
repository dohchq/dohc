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
function fixture(
  access: "view" | "comment" | "edit" = "edit",
  paths = ["Tasks"],
  versionId: string | null = null,
  content = source,
) {
  const writes: unknown[] = [];
  const controls = createSharedAutomationControls({
    metadata: { access, effectiveSelector: { paths, versionId } },
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 60_000,
    request: async (path, init) => {
      if (path === "/api/view/current?collectionPath=Tasks")
        return Response.json({
          ok: true,
          files: paths.some((path) => path === "Tasks" || path === "Tasks/automations.yaml")
            ? [
                {
                  path: "Tasks/automations.yaml",
                  blobSha256: hash(content),
                  contentKind: "text",
                  automationSwitchable: true,
                },
              ]
            : [{ path: "Tasks/one.md", blobSha256: hash("record"), contentKind: "text" }],
        });
      if (path.startsWith("/api/view/blob/")) return new Response(content);
      if (path === "/api/view/collection-writes") {
        writes.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, outcome: "accepted", submitId: input.submitId });
      }
      throw new Error(path);
    },
  });
  return { controls, writes };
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
it("exposes personal steps read-only and refuses them before the link write", async () => {
  const personal = `${source}      - wake-agent: Check\n        person: user_ana\n`;
  const f = fixture("edit", ["Tasks"], null, personal);
  const listed = await f.controls.list("Tasks");
  expect(listed.file.status === "read" && listed.file.entries[0]?.canSwitch).toBe(false);
  await expect(
    f.controls.switch("Tasks", { ...input, expectedContentHash: hash(personal) }),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(f.writes).toEqual([]);
});
