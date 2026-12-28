import { describe, expect, it } from "vitest";
import {
  formatInboxRecordMarkdown,
  InboxCapturedItem,
  InboxCaptureFilesInput,
  InboxCaptureFilesResult,
  InboxPastedImage,
  type InboxPastedImageMimeType,
  InboxSkippedFile,
  isInboxAttachmentPath,
  isInboxRecordPath,
  sanitizeInboxSingleLine,
  validateInboxUrl,
} from "./inbox";

describe("inbox contracts", () => {
  it("keeps the retired capture formats readable without accepting picker results as input", () => {
    const mimeType: InboxPastedImageMimeType = "image/png";
    const image = InboxPastedImage.parse({ name: "scan.png", mimeType, bytesBase64: "iVBORw==" });
    const input = { pick: true, pastedImages: [image] };
    expect(InboxCaptureFilesInput.parse(input)).toEqual(input);
    expect(InboxCaptureFilesInput.safeParse({ ...input, pickedPaths: ["scan.png"] }).success).toBe(
      false,
    );

    const item = InboxCapturedItem.parse({
      path: "Incoming/scan.md",
      recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      title: "Scan",
      attachments: ["Incoming/files/scan.png"],
    });
    const skipped = InboxSkippedFile.parse({ name: ".env", reason: "secret-file" });
    const result = { items: [item], skipped: 1, skippedSources: [skipped], createdInbox: true };
    expect(InboxCaptureFilesResult.parse(result)).toEqual(result);
  });

  it("rejects non-http(s) and malformed URLs", () => {
    expect(validateInboxUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(validateInboxUrl("http://example.org")).toBe("http://example.org/");
    expect(() => validateInboxUrl("javascript:alert(1)")).toThrow(/http:\/\/ and https:\/\//);
    expect(() => validateInboxUrl("file:///etc/passwd")).toThrow(/http:\/\/ and https:\/\//);
    expect(() => validateInboxUrl("data:text/html,hi")).toThrow(/http:\/\/ and https:\/\//);
    expect(() => validateInboxUrl("https://example.com/\nEvil: true")).toThrow(/control/);
  });

  it("prevents YAML frontmatter injection in title, id, and URL", () => {
    const markdown = formatInboxRecordMarkdown({
      recordId: "rec-1",
      title: 'Evil: true\n---\n# Injected\nStatus: "Filed"',
      source: "webhook",
      kind: "webhook",
      receivedIso: "2026-11-23T12:00:00Z",
      body: "---\nStatus: Filed\n---\nPayload with ``` triple backticks",
      codeBlock: { header: "", info: "json" },
    });

    const frontmatterMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(markdown);
    expect(frontmatterMatch).not.toBeNull();
    const frontmatter = frontmatterMatch![1]!;
    const body = frontmatterMatch![2]!;
    // Title is serialized as a single YAML string value, never injecting a Status line.
    expect(frontmatter.match(/^Status:/gmu)).toHaveLength(1);
    expect(frontmatter).toContain("Status: New");
    // Body is wrapped in a fence longer than the triple backticks inside it.
    expect(body).toContain("````json\n");
    expect(body).toContain("\n````\n");
  });

  it("validates Incoming record and attachment paths strictly", () => {
    expect(isInboxRecordPath("Incoming/note.md")).toBe(true);
    expect(isInboxRecordPath("Incoming/collection.yaml")).toBe(false);
    expect(isInboxRecordPath("Incoming/files/note.md")).toBe(false);
    expect(isInboxRecordPath("Notes/note.md")).toBe(false);
    expect(isInboxRecordPath("Inbox/note.md")).toBe(false);
    expect(isInboxAttachmentPath("Incoming/files/receipt.pdf")).toBe(true);
    expect(isInboxAttachmentPath("Incoming/files/sub/receipt.pdf")).toBe(true);
    expect(isInboxAttachmentPath("Incoming/files/../secret.txt")).toBe(false);
    expect(isInboxAttachmentPath("Notes/receipt.pdf")).toBe(false);
    expect(sanitizeInboxSingleLine("a\u0000b\nc\td")).toBe("a b c d");
  });
});
