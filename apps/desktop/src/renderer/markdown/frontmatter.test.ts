import { describe, expect, it } from "vitest";
import { applyFrontmatter, parseFrontmatter } from "./frontmatter";
import { EDGE_MARKDOWN } from "./frontmatter.edge-fixture";

describe("markdown frontmatter helpers", () => {
  it("writes back only the edited key beside hostile keys and exact integers", () => {
    const { meta } = parseFrontmatter(EDGE_MARKDOWN);

    expect(applyFrontmatter(EDGE_MARKDOWN, { ...meta, status: "ready" })).toBe(
      EDGE_MARKDOWN.replace("status: draft", "status: ready"),
    );
  });
});
