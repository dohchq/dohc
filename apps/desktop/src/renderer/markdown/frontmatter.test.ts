import { describe, expect, it } from "vitest";
import { applyFrontmatter, frontmatterEntries, parseFrontmatter } from "./frontmatter";
import { EDGE_MARKDOWN } from "./frontmatter.edge-fixture";

describe("markdown frontmatter helpers", () => {
  it("keeps malformed frontmatter visible as body text", () => {
    const markdown = ["---", "title: Broken", "tags: [", "---", "# Body"].join("\n");

    expect(parseFrontmatter(markdown)).toEqual({ meta: {}, body: markdown });
    expect(frontmatterEntries(markdown)).toEqual([]);
  });

  it("reads values the settle keeps as text and writes back only the changed key", () => {
    const markdown = [
      "---",
      "count: !custom 7",
      "flag: !!bool yes",
      "id: 99999999999999999999",
      "title: Draft",
      "---",
      "",
      "Body",
    ].join("\n");

    expect(parseFrontmatter(markdown).meta).toEqual({
      count: "7",
      flag: "yes",
      id: "99999999999999999999",
      title: "Draft",
    });
    expect(applyFrontmatter(markdown, { ...parseFrontmatter(markdown).meta, title: "Plan" })).toBe(
      markdown.replace("title: Draft", "title: Plan"),
    );
  });

  it("writes back only the edited key beside hostile keys and exact integers", () => {
    const { meta } = parseFrontmatter(EDGE_MARKDOWN);

    expect(applyFrontmatter(EDGE_MARKDOWN, { ...meta, status: "ready" })).toBe(
      EDGE_MARKDOWN.replace("status: draft", "status: ready"),
    );
  });
});
