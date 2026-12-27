import { describe, expect, it } from "vitest";
import { extractWorkspaceHeadings, resolveWorkspaceHeadingAnchorTarget } from "./workspaceHeadings";

describe("workspace headings", () => {
  it("extracts ATX and setext headings with deterministic duplicate anchors", () => {
    const markdown = [
      "# Launch Plan",
      "intro",
      "## Pricing & Regions",
      "first",
      "## Pricing & Regions",
      "second",
      "Appendix",
      "========",
      "tail",
    ].join("\n");
    const headings = extractWorkspaceHeadings(markdown);
    expect(
      headings.map(({ text, level, anchor, occurrence }) => ({ text, level, anchor, occurrence })),
    ).toEqual([
      { text: "Launch Plan", level: 1, anchor: "launch-plan", occurrence: 0 },
      { text: "Pricing & Regions", level: 2, anchor: "pricing-regions", occurrence: 0 },
      { text: "Pricing & Regions", level: 2, anchor: "pricing-regions-1", occurrence: 1 },
      { text: "Appendix", level: 1, anchor: "appendix", occurrence: 0 },
    ]);
    expect(headings.map((heading) => heading.line)).toEqual([1, 3, 5, 7]);
  });

  it("skips note properties and preserves escaped punctuation and file line numbers", () => {
    const markdown = "---\r\nStatus: New\r\n---\r\n\r\n# foo\\_bar and 5 \\* 3\r\n";
    expect(extractWorkspaceHeadings(markdown)).toMatchObject([
      { text: "foo_bar and 5 * 3", level: 1, line: 5 },
    ]);
  });

  it("finds a section linked by its heading's own words", () => {
    const headings = extractWorkspaceHeadings("# B\n## Plan\n## Next steps: Q&A\n## plan\n");
    const line = (anchor: string) =>
      resolveWorkspaceHeadingAnchorTarget(headings, { anchor })?.line;
    expect(line("Plan")).toBe(2);
    expect(line("Next steps: Q&A")).toBe(3);
    expect(line("Next%20steps%3A%20Q%26A")).toBe(3);
    // The anchor dohc gives a repeated heading still names that heading.
    expect(line("plan-1")).toBe(4);
    expect(line("Later")).toBeUndefined();
    expect(line("")).toBeUndefined();
  });
});
