import { describe, expect, it } from "vitest";
import {
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENT_REMOVED_BODY,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  DIRECT_FILENAME_MAX_CHARS,
  DIRECT_ROUTES,
  directAttachmentSummary,
  directDisplayBody,
  directMessagePreview,
  directMimeForFilename,
  isDirectAttachmentFilename,
  isDirectAttachmentMimeType,
  isDirectMessageBody,
  isSafeRasterImage,
  parseDirectAttachment,
  parseDirectMessage,
  removeDirectAttachment,
  sanitizeDirectAttachmentFilename,
  type DirectAttachment,
} from "./directMessages";

const SHA = "a".repeat(64);
const sampleAttachment: DirectAttachment = {
  attachmentId: "att-1",
  filename: "photo.png",
  mimeType: "image/png",
  byteLength: 128,
  sha256: SHA,
  previewable: true,
};

describe("direct message attachment contract", () => {
  it("exports expected limits and routes", () => {
    expect(DIRECT_ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(DIRECT_ATTACHMENTS_MAX_PER_MESSAGE).toBe(10);
    expect(DIRECT_FILENAME_MAX_CHARS).toBe(255);
    expect(DIRECT_ROUTES.uploadAttachment).toBe("/sync/direct/attachments");
    expect(DIRECT_ROUTES.downloadAttachment).toBe(
      "/sync/direct/conversations/:conversationId/attachments/:attachmentId",
    );
    expect(DIRECT_ROUTES.deleteAttachment).toBe(
      "/sync/direct/conversations/:conversationId/attachments/:attachmentId",
    );
    expect(DIRECT_ROUTES.sendAttached).toBe("/sync/direct/send-attached");
  });

  it("validates filenames (allowing Unicode joiners while blocking path separators, controls, and bidi controls) and MIME types", () => {
    expect(isDirectAttachmentFilename("report (final).pdf")).toBe(true);
    expect(isDirectAttachmentFilename("写真.png")).toBe(true);
    expect(isDirectAttachmentFilename("Family-👩‍👧.png")).toBe(true);
    expect(isDirectAttachmentFilename("گزارش‌ها.pdf")).toBe(true);
    expect(isDirectAttachmentFilename("می‌خواهم.pdf")).toBe(true);
    expect(isDirectAttachmentFilename("")).toBe(false);
    expect(isDirectAttachmentFilename("   ")).toBe(false);
    expect(isDirectAttachmentFilename(".")).toBe(false);
    expect(isDirectAttachmentFilename("..")).toBe(false);
    expect(isDirectAttachmentFilename("a/b.txt")).toBe(false);
    expect(isDirectAttachmentFilename("a\\b.txt")).toBe(false);
    expect(isDirectAttachmentFilename("bad\x00name.txt")).toBe(false);
    expect(isDirectAttachmentFilename("photo\u202Egnp.exe")).toBe(false);
    expect(isDirectAttachmentFilename("spoof\u2066.txt")).toBe(false);
    expect(isDirectAttachmentFilename("x".repeat(DIRECT_FILENAME_MAX_CHARS + 1))).toBe(false);

    expect(isDirectAttachmentMimeType("image/png")).toBe(true);
    expect(isDirectAttachmentMimeType("image/svg+xml")).toBe(true);
    expect(isDirectAttachmentMimeType("application/octet-stream")).toBe(true);
    expect(isDirectAttachmentMimeType("Image/PNG")).toBe(false);
    expect(isDirectAttachmentMimeType("text/plain; charset=utf-8")).toBe(false);
    expect(isDirectAttachmentMimeType("not-a-mime")).toBe(false);

    expect(isDirectMessageBody("")).toBe(false);
    expect(isDirectMessageBody("hello")).toBe(true);
  });

  it("parses messages backwards-compatibly with optional attachments", () => {
    const base = {
      seq: 1,
      messageId: "m-1",
      authorId: "u-1",
      authorName: "Ana",
      body: "hello",
      createdAtMs: 1000,
    };
    expect(parseDirectMessage(base)).toEqual(base);
    expect(parseDirectMessage({ ...base, body: "", attachments: [sampleAttachment] })).toEqual({
      ...base,
      body: "",
      attachments: [sampleAttachment],
    });
    expect(parseDirectMessage({ ...base, attachments: [] })).toEqual(base);
    expect(
      parseDirectMessage({ ...base, attachments: [{ ...sampleAttachment, byteLength: 0 }] }),
    ).toBeNull();
    expect(
      parseDirectMessage({
        ...base,
        attachments: [{ ...sampleAttachment, byteLength: DIRECT_ATTACHMENT_MAX_BYTES + 1 }],
      }),
    ).toBeNull();
    expect(
      parseDirectMessage({
        ...base,
        attachments: Array.from({ length: DIRECT_ATTACHMENTS_MAX_PER_MESSAGE + 1 }, (_, i) => ({
          ...sampleAttachment,
          attachmentId: `att-${i}`,
        })),
      }),
    ).toBeNull();
    expect(parseDirectAttachment({ ...sampleAttachment, sha256: "not-hex" })).toBeNull();
  });

  it("formats attachment summaries and nonempty previews when body is empty or attachments are removed", () => {
    expect(directAttachmentSummary([])).toBe("");
    expect(directAttachmentSummary([{ filename: "cat.png", previewable: true }])).toBe(
      "Photo: cat.png",
    );
    expect(directAttachmentSummary([{ filename: "notes.pdf", previewable: false }])).toBe(
      "Attachment: notes.pdf",
    );
    expect(
      directAttachmentSummary([
        { filename: "a.png", previewable: true },
        { filename: "b.jpg", previewable: true },
      ]),
    ).toBe("2 photos");
    expect(
      directAttachmentSummary([
        { filename: "a.png", previewable: true },
        { filename: "b.pdf", previewable: false },
      ]),
    ).toBe("2 attachments");
    expect(directMessagePreview({ body: "Look here", attachments: [sampleAttachment] })).toBe(
      "Look here",
    );
    expect(directMessagePreview({ body: "", attachments: [sampleAttachment] })).toBe(
      "Photo: photo.png",
    );
    expect(directMessagePreview({ body: "", attachments: [] })).toBe(
      DIRECT_ATTACHMENT_REMOVED_BODY,
    );
  });

  it("verifies DM safe raster magic bytes and rejects SVG/HTML/spoofed payloads", () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const jpeg = new Uint8Array([255, 216, 255, 224]);
    const gif89 = new TextEncoder().encode("GIF89a\x01\x00");
    const gif87 = new TextEncoder().encode("GIF87a\x01\x00");
    const webp = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56]);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

    expect(isSafeRasterImage("image/png", png)).toBe(true);
    expect(isSafeRasterImage("image/jpeg", jpeg)).toBe(true);
    expect(isSafeRasterImage("image/gif", gif89)).toBe(true);
    expect(isSafeRasterImage("image/gif", gif87)).toBe(true);
    expect(isSafeRasterImage("image/webp", webp)).toBe(true);

    expect(isSafeRasterImage("image/svg+xml", svg)).toBe(false);
    expect(isSafeRasterImage("text/html", html)).toBe(false);
    expect(isSafeRasterImage("image/png", svg)).toBe(false);
    expect(isSafeRasterImage("image/webp", new TextEncoder().encode("RIFF1234WAVE"))).toBe(false);
  });

  it("deduplicates filename sanitization, MIME inference, fallback body suppression, and local attachment removal", () => {
    expect(sanitizeDirectAttachmentFilename("dir/notes.md")).toBe("notes.md");
    expect(sanitizeDirectAttachmentFilename("a\u202eb.pdf")).toBe("ab.pdf");
    expect(sanitizeDirectAttachmentFilename("..")).toBeNull();
    expect(directMimeForFilename("pic.PNG")).toBe("image/png");
    expect(directMimeForFilename("doc.md")).toBe("text/markdown");
    expect(directMimeForFilename("archive.bin")).toBe("application/octet-stream");

    expect(directDisplayBody({ body: "Photo: photo.png", attachments: [sampleAttachment] })).toBe(
      "",
    );
    expect(directDisplayBody({ body: "Caption", attachments: [sampleAttachment] })).toBe("Caption");
    const removed = removeDirectAttachment(
      [
        {
          seq: 1,
          messageId: "m1",
          authorId: "u1",
          authorName: null,
          body: "Photo: photo.png",
          createdAtMs: 1,
          attachments: [sampleAttachment],
        },
      ],
      "att-1",
    );
    expect(removed[0]?.attachments).toBeUndefined();
    expect(removed[0]?.body).toBe(DIRECT_ATTACHMENT_REMOVED_BODY);
  });
});
