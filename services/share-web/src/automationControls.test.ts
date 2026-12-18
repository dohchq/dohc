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
  automationSwitchable = true,
) {
  const calls: string[] = [],
    writes: unknown[] = [];
  let outcome = "accepted",
    unknown = false;
  const controls = createSharedAutomationControls({
    metadata: { access, effectiveSelector: { paths, versionId } },
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 60_000,
    request: async (path, init) => {
      calls.push(path);
      if (path === "/api/view/current?collectionPath=Tasks")
        return Response.json({
          ok: true,
          files: paths.some((path) => path === "Tasks" || path === "Tasks/automations.yaml")
            ? [
                {
                  path: "Tasks/automations.yaml",
                  blobSha256: hash(content),
                  contentKind: "text",
                  automationSwitchable,
                },
              ]
            : [{ path: "Tasks/one.md", blobSha256: hash("record"), contentKind: "text" }],
        });
      if (path.startsWith("/api/view/blob/")) return new Response(content);
      if (path === "/api/view/collection-writes") {
        writes.push(JSON.parse(String(init?.body)));
        if (unknown) throw new Error("lost reply");
        return outcome === "accepted"
          ? Response.json({ ok: true, outcome, submitId: input.submitId })
          : Response.json(
              {
                ok: false,
                outcome,
                path: "Tasks/automations.yaml",
                currentBlobSha256: hash("newer"),
              },
              { status: 409 },
            );
      }
      throw new Error(path);
    },
  });
  return {
    controls,
    calls,
    writes,
    loseReply: () => {
      unknown = true;
    },
    stale: () => {
      outcome = "stale";
    },
  };
}
it.each(["view", "comment", "edit"] as const)(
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
it("reads a version's saved definition read-only and never requests a file share's sibling", async () => {
  const version = fixture("edit", ["Tasks"], "saved");
  await expect(version.controls.list("Tasks")).resolves.toMatchObject({
    canSwitch: false,
    file: { status: "read" },
  });
  await expect(version.controls.switch("Tasks", input)).resolves.toMatchObject({
    status: "unavailable",
  });
  const file = fixture("edit", ["Tasks/one.md"]);
  await expect(file.controls.list("Tasks")).resolves.toMatchObject({
    canSwitch: false,
    file: { status: "missing" },
  });
  expect(file.calls).toEqual(["/api/view/current?collectionPath=Tasks"]);
  await expect(
    fixture("edit", ["Tasks/automations.yaml"]).controls.list("Tasks"),
  ).resolves.toMatchObject({ canSwitch: false, file: { status: "read" } });
});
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
