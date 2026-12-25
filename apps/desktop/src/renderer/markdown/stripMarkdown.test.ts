import { describe, expect, it } from "vitest";
import { stripMarkdown } from "./stripMarkdown";

const strip = (source: string) => stripMarkdown(source).text;

describe("stripMarkdown", () => {
  it("keeps the words of an agent's reply and drops its syntax", () => {
    expect(
      strip(
        '## Plan for **Friday**\n\nI\'m in the *Personal* workspace, with `Hello.md`.\n\n- one\n- [x] two\n3. three\n\n> Remember the ferry.\n\n---\n\nSee [the plan](https://example.com/plan "Plan") and ![the cabin](https://example.com/c.png).',
      ),
    ).toBe(
      "Plan for Friday\n\nI'm in the Personal workspace, with Hello.md.\n\n• one\n• two\n3. three\n\nRemember the ferry.\n\n\nSee the plan and the cabin.",
    );
  });
});
