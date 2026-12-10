import { frontmatterMapValues } from "@dohc/ydoc-projection/frontmatter-map";
import { describe, expect, it } from "vitest";
import {
  applyFrontmatter,
  displayFrontmatterValue,
  frontmatterEntries,
  frontmatterEntriesFromPairs,
  parseFrontmatter,
} from "./frontmatter";
import { EDGE_DISPLAY, EDGE_MARKDOWN, receivedYDoc } from "./frontmatter.edge-fixture";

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

  it("applies properties while preserving the markdown body", () => {
    const markdown = "---\nid: note-1\ntitle: Plan\n---\n\n# Plan\n";

    expect(
      applyFrontmatter(markdown, {
        id: "note-1",
        title: "Plan",
        status: "active",
      }),
    ).toBe("---\nid: note-1\ntitle: Plan\nstatus: active\n---\n\n# Plan\n");
  });

  it("shows exact integers and hostile keys as the YAML the file holds", () => {
    const doc = receivedYDoc(EDGE_MARKDOWN);
    try {
      const fromFile = frontmatterEntries(EDGE_MARKDOWN);
      const fromDocument = frontmatterEntriesFromPairs(
        Object.entries(frontmatterMapValues(doc.getMap("frontmatter"))),
      );
      for (const entries of [fromFile, fromDocument]) {
        expect(Object.fromEntries(entries.map((entry) => [entry.key, entry.value]))).toEqual(
          EDGE_DISPLAY,
        );
      }
    } finally {
      doc.destroy();
    }
    expect(displayFrontmatterValue([9007199254740993n])).toBe("- 9007199254740993");
  });

  it("writes back only the edited key beside hostile keys and exact integers", () => {
    const { meta } = parseFrontmatter(EDGE_MARKDOWN);

    expect(applyFrontmatter(EDGE_MARKDOWN, { ...meta, status: "ready" })).toBe(
      EDGE_MARKDOWN.replace("status: draft", "status: ready"),
    );
  });
});
