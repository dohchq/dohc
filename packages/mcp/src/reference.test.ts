import { describe, expect, it } from "vitest";
import { REFERENCE_PATH, renderReference } from "./reference";

describe("CLI, MCP, and app channel reference", () => {
  it(`matches ${REFERENCE_PATH}`, async () => {
    await expect(await renderReference()).toMatchFileSnapshot(`../../../${REFERENCE_PATH}`);
  });
});
