import { expect, it } from "vitest";
import {
  canvasInvitationUrlFor,
  inviterDisplayName,
  shareCodeForRelay,
  shareInvitationMessage,
} from "./shareInvitationMessage";

const invitation = {
  recipientEmail: "friend@example.test",
  inviterEmail: "owner@dohc.test",
  inviterName: "Sam Rivera",
  subjectName: "Trip plan",
  access: "edit",
  browserInvitationUrl: "https://share.example.test/s/edit/grant-0",
  shareCode: "dohc-share:share-0:https://relay.example.test",
};

it("keeps a name only when it cannot pass for an address or a website", () => {
  expect(inviterDisplayName("  Sam\n Rivera ")).toBe("Sam Rivera");
  expect(inviterDisplayName("J.K. Rowling")).toBe("J.K. Rowling");
  expect(inviterDisplayName("محمد\u200cرضا")).toBe("محمد\u200cرضا");
  expect(inviterDisplayName("Zoë O'Neil-Ng")).toBe("Zoë O'Neil-Ng");
  for (const name of [
    "sam@example.test",
    "Sam <ceo@example.test>",
    "paypal.com",
    "Support at drive.dohc.computer",
    "http://x",
    "例え.テスト",
    "例え。テスト",
    "<b>Sam</b>",
  ])
    expect(inviterDisplayName(name), name).toBeNull();
});

it("shows a name or item name with markup as text", () => {
  const message = shareInvitationMessage({
    ...invitation,
    inviterName: `Sam "&" <img src=x>`,
    subjectName: `<script>alert("x")</script> & 'notes'`,
  });
  expect(message.html).not.toMatch(/<script|<img/u);
  expect(message.html).toContain(
    "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; &#39;notes&#39;",
  );
});

it("keeps a hostile name on one line, capped, and inside the quotation marks", () => {
  const name = `Invoice\r\nBcc: victim@example.test\n\n\u0000\u001b[31m‮"  now\t open https://evil.example.test" ${"x".repeat(500)}`;
  const message = shareInvitationMessage({ ...invitation, subjectName: name });
  const shown = /shared "(.*)" with you$/u.exec(message.subject)?.[1];

  expect(message.subject).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}‮]/u);
  expect(shown).toBeDefined();
  expect(Array.from(shown!)).toHaveLength(120);
  expect(shown).not.toContain('"');
  expect(
    shown!.startsWith(
      "Invoice Bcc: victim@example.test [31m' now open https://evil.example.test' xxx",
    ),
  ).toBe(true);
  expect(message.text.split("\n")).toHaveLength(11);
});

it("builds the share code apps/desktop/src/workspaces/syncCode.ts parseShareCode accepts", () => {
  expect(
    shareCodeForRelay("0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d", "https://relay.example.test"),
  ).toBe("dohc-share:0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d:https://relay.example.test");
  expect(shareCodeForRelay("share-0", "https://relay.example.test:8443/")).toBe(
    "dohc-share:share-0:https://relay.example.test:8443",
  );
  expect(shareCodeForRelay("share-0", "http://127.0.0.1:1788")).toBe(
    "dohc-share:share-0:http://127.0.0.1:1788",
  );
});

it("gives a canvas its own address only where the browser and the relay are one server", () => {
  const at = (relay?: string, browser?: string) =>
    canvasInvitationUrlFor("share-0", { relay, browser });
  expect(at("https://drive.example.test/", "https://drive.example.test")).toBe(
    "https://drive.example.test/s/canvas/share-0",
  );
  expect(at("https://drive.example.test", "HTTPS://Drive.example.test:443/")).toBe(
    "https://drive.example.test/s/canvas/share-0",
  );
  expect(at("https://relay.example.test", "https://share.example.test")).toBeNull();
  expect(at("https://drive.example.test")).toBeNull();
  expect(at(undefined, "https://drive.example.test")).toBeNull();
});

it.each(["view", "comment", "edit"])(
  "gives a canvas invitation at %s one button that opens the canvas",
  (access) => {
    const canvasInvitationUrl = "https://drive.example.test/s/canvas/share-0";
    const { text, html } = shareInvitationMessage({
      ...invitation,
      access,
      canvas: true,
      canvasInvitationUrl,
    });
    expect(text.split("\n").slice(2, 8)).toEqual([
      "Open canvas:",
      canvasInvitationUrl,
      "Sign in with friend@example.test.",
      "",
      "Share code, if the link does not open dohc:",
      invitation.shareCode,
    ]);
    expect(html!.match(/class="btn-a"/gu)).toHaveLength(1);
    expect(html).toContain(">Open canvas</a>");
    for (const body of [text, html!]) {
      expect(body).not.toContain(invitation.browserInvitationUrl);
      expect(body).not.toContain("Shared with me");
    }
  },
);
