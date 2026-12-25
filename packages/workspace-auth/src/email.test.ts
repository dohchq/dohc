import { describe, expect, it } from "vitest";
import { emailHtml, item, sender, strong } from "./email";

describe("emailHtml", () => {
  it("shows every string it is given as text", () => {
    const page = emailHtml({
      title: `<title>"x"`,
      preheader: "<b>early</b>",
      card: [sender(`<img src=x onerror=1>`, `a"b@example.test`), item(`<script>`, "&")],
      footer: [`</td><script>`, strong("<i>")],
    });
    expect(page).not.toMatch(/<(script|img|i)[\s>]/u);
    expect(page).not.toContain("<b>early");
    expect(page).toContain("&lt;title&gt;&quot;x&quot;");
    expect(page).toContain('href="mailto:a&quot;b@example.test"');
  });
});
