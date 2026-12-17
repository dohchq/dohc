import { describe, expect, it } from "vitest";
import { accountEmail, button, emailHtml, item, sender, strong } from "./email";

const reset = {
  to: "person@example.com",
  subject: "Reset your dohc password",
  heading: "Reset your password",
  body: "Choose a new password for your account. This link works for 1 hour.",
  action: "Choose a new password",
  url: "https://drive.example.test/account/reset-password?token=a&next=%2Faccount",
  note: "If you did not ask for a new password, ignore this email. Your password stays as it is.",
};

describe("accountEmail", () => {
  it("refuses a link that is not a web link", () => {
    expect(() => accountEmail({ ...reset, url: "javascript:alert(1)" })).toThrow(/web link/u);
    expect(() => button("not a url", "Open")).toThrow(/web link/u);
  });
});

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
