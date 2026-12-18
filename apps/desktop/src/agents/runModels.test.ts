import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { createRunModels } from "./runModels";

describe("run models", () => {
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
