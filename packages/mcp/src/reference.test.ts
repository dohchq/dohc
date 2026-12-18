import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCP_RETURNS,
  MCP_TOOL_GROUPS,
  REFERENCE_PATH,
  mcpToolNames,
  renderReference,
} from "./reference";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CLI, MCP, and app channel reference", () => {
  it(`matches ${REFERENCE_PATH}`, async () => {
    await expect(await renderReference()).toMatchFileSnapshot(`../../../${REFERENCE_PATH}`);
  });

  it("says what every registered MCP tool returns, and nothing more", async () => {
    const contexts = [undefined, "view", "comment", "edit"] as const;
    const registered = await Promise.all(contexts.map((context) => mcpToolNames(context)));
    const allRegistered = [...new Set(registered.flat())].sort();
    expect(Object.keys(MCP_RETURNS).sort()).toEqual(allRegistered);
    expect(MCP_TOOL_GROUPS.flatMap((group) => group.tools).sort()).toEqual(allRegistered);
    const page = await renderReference();
    for (const name of registered.flat()) expect(page).toContain(`### \`${name}\``);
    expect(page).toContain("**Core everyday building**");
    expect(page).toContain("**Internal sync, live-document, and recovery**");
  });
});
