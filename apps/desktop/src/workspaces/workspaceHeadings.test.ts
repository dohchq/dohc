import { describe, expect, it } from "vitest";
import {
  extractWorkspaceHeadings,
  findWorkspaceHeading,
  resolveWorkspaceHeadingAnchorTarget,
} from "./workspaceHeadings";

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
    const { startOffset, endOffset } = headings[1]!;
    expect(markdown.slice(startOffset, endOffset).trimEnd()).toBe("## Pricing & Regions\nfirst");
  });

  it("ignores headings in fenced and indented code", () => {
    const headings = extractWorkspaceHeadings(
      [
        "```md",
        "# hidden",
        "```not-a-close",
        "## still hidden",
        "```",
        "    ## also hidden",
        "## Visible",
      ].join("\n"),
    );
    expect(headings.map((heading) => heading.text)).toEqual(["Visible"]);
  });

  it("resolves encoded anchors and falls back to text occurrence", () => {
    const headings = extractWorkspaceHeadings("## Café plan\nA\n## Café plan\nB");
    expect(findWorkspaceHeading(headings, { anchor: "caf%C3%A9-plan" })?.line).toBe(1);
    expect(
      findWorkspaceHeading(headings, {
        anchor: "caf%C3%A9-plan",
        occurrence: 1,
      })?.line,
    ).toBe(3);
    expect(
      findWorkspaceHeading(headings, {
        anchor: "caf%C3%A9-plan-1",
        occurrence: 1,
      })?.line,
    ).toBe(3);
    expect(findWorkspaceHeading(headings, { text: "Café plan", occurrence: 1 })?.line).toBe(3);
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

  it("prefers the heading whose own words match over a repeat's anchor", () => {
    const headings = extractWorkspaceHeadings("## Plan\n## Plan\n## Plan 1\n## plan\n");
    const line = (anchor: string) =>
      resolveWorkspaceHeadingAnchorTarget(headings, { anchor })?.line;
    expect(line("Plan 1")).toBe(3);
    expect(line("plan")).toBe(1);
    const cased = extractWorkspaceHeadings("## plan\n## Plan\n");
    expect(resolveWorkspaceHeadingAnchorTarget(cased, { anchor: "Plan" })?.line).toBe(2);
  });
});
