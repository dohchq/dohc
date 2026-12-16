import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { createRunModels } from "./runModels";

describe("run models", () => {
  it("keeps each message's pick per workspace, across a restart", async () => {
    const root = await createTestScratch("dohc-run-models-");
    const path = () => join(root, "agent-run-models.json");
    const models = createRunModels(path);
    await models.remember("workspace-a", "message-1", { tool: "claude", id: "opus" }, "nova");
    await models.remember("workspace-a", "message-1", { tool: "claude", id: "sonnet" }, "nova");
    await models.remember("workspace-b", "message-2", { tool: "claude", id: "haiku" }, "nova");
    expect(await models.modelFor("workspace-a", "message-1", "nova", "claude")).toBe("sonnet");
    expect(await models.modelFor("workspace-b", "message-1", "nova", "claude")).toBeUndefined();
    expect(await models.modelFor("workspace-a", "message-1", "another", "claude")).toBeUndefined();
    const restarted = createRunModels(path);
    expect(await restarted.modelFor("workspace-b", "message-2", "nova", "codex")).toBeUndefined();
    expect(await restarted.modelFor("workspace-b", "message-2", "nova", "claude")).toBe("haiku");
    await expect(
      restarted.remember("workspace-a", "message-3", { tool: "claude", id: "--yolo" }, "nova"),
    ).rejects.toThrow();
  });

  it("drops the oldest picks past its limit and sets a damaged file aside", async () => {
    const root = await createTestScratch("dohc-run-models-");
    const path = () => join(root, "agent-run-models.json");
    const models = createRunModels(path, 3);
    for (let index = 0; index < 4; index += 1)
      await models.remember(
        "workspace",
        `message-${index}`,
        { tool: "claude", id: "opus" },
        "nova",
      );
    expect(await models.modelFor("workspace", "message-0", "nova", "claude")).toBeUndefined();
    expect(await models.modelFor("workspace", "message-3", "nova", "claude")).toBe("opus");
    expect(JSON.parse(await readFile(path(), "utf8"))).toHaveLength(3);

    await writeFile(path(), "{");
    const damaged = createRunModels(path);
    expect(await damaged.modelFor("workspace", "message-1", "nova", "claude")).toBeUndefined();
    expect(await readFile(`${path()}.damaged`, "utf8")).toBe("{");
  });
});
