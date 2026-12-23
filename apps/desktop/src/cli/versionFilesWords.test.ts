import { describe, expect, it } from "vitest";
import type { VersionFilesOutcome } from "@dohc/workspace-engine-client";
import { versionFilesWords, type VersionFilesChange } from "./versionFilesWords";

type Blocked = Extract<VersionFilesOutcome, { kind: "blocked" }>["files"][number];
type Unwritten = Extract<VersionFilesOutcome, { kind: "unwritten" }>["files"][number];

const MB = 1 << 20;
const held = [{ path: "held.md" }];
const blocked = (group: Partial<Blocked> & Pick<Blocked, "reason">, change?: VersionFilesChange) =>
  versionFilesWords(
    { kind: "blocked", files: [{ count: 1, files: held, ...group }] },
    change ?? "switch",
    "Main",
    "Draft",
  );
const unwritten = (
  reason: Unwritten["reason"],
  from: string | null = "Draft",
  change: VersionFilesChange = "switch",
) =>
  versionFilesWords(
    { kind: "unwritten", files: [{ reason, count: 1, files: held }] },
    change,
    "Main",
    from,
  );

describe("versionFilesWords", () => {
  it("names the file that stopped a switch and says what clears it", () => {
    expect(blocked({ reason: "open" })).toBe(
      "dohc didn't switch to Main because another program has held.md open. You're still on Draft. Close the file there, then switch again.",
    );
    expect(blocked({ reason: "denied" })).toBe(
      "dohc didn't switch to Main because it can't change held.md. The file or its folder is read-only, or dohc doesn't have permission. You're still on Draft. Allow changes to it, then switch again.",
    );
    expect(blocked({ reason: "just-saved" })).toBe(
      "dohc didn't switch to Main because held.md was just saved. You're still on Draft. Switch again.",
    );
    expect(blocked({ reason: "unsaveable" })).toBe(
      "dohc didn't switch to Main because it can't save held.md in History. It is a link, a folder or not text. You're still on Draft. Move it out of the folder, then switch again.",
    );
    expect(blocked({ reason: "held-change" })).toBe(
      "dohc didn't switch to Main because held.md changed outside dohc and History does not have that change. You're still on Draft. Run dohc document keep-outside-change <path> to keep it as a copy, then switch again.",
    );
    expect(blocked({ reason: "unwritten" })).toBe(
      "dohc didn't switch to Main because it couldn't write held.md. You're still on Draft. Check the disk and the folder's access, then switch again.",
    );
  });

  it.each([
    [12 * MB, 10 * MB, "12 MB, limit 10 MB"],
    [1.5 * MB, MB, "1.5 MB, limit 1 MB"],
    [MB + 1, MB, "1048577 bytes, limit 1 MB"],
  ])("gives a large file's size and the limit (%i of %i)", (byteLength, limitBytes, size) => {
    expect(
      blocked({ reason: "too-large", files: [{ path: "held.md", byteLength, limitBytes }] }),
    ).toBe(
      `dohc didn't switch to Main because held.md is too large to save in History (${size}). You're still on Draft. Move it out of the folder, then switch again.`,
    );
  });

  it("gives each of several large files its own size", () => {
    const files = [12, 11.5].map((size, index) => ({
      path: `${index}.md`,
      byteLength: size * MB,
      limitBytes: 10 * MB,
    }));
    expect(blocked({ reason: "too-large", count: 2, files })).toContain(
      "because 0.md (12 MB, limit 10 MB) and 1.md (11.5 MB, limit 10 MB) are too large to save in History. You're still on Draft. Move them out of the folder,",
    );
  });

  it("says whether the new version was made", () => {
    expect(blocked({ reason: "open" }, "create")).toBe(
      "dohc didn't create Main because another program has held.md open. You're still on Draft. Close the file there, then create it again.",
    );
    expect(blocked({ reason: "denied" }, "created")).toBe(
      "Created Main, but didn't switch to it because dohc can't change held.md. The file or its folder is read-only, or dohc doesn't have permission. You're still on Draft. Allow changes to it, then switch to it.",
    );
  });

  it("names three files, counts the rest, and counts files with other reasons", () => {
    const files = ["a (1).md", "b\nc.md", "d.md"].map((path) => ({ path }));
    expect(
      versionFilesWords(
        {
          kind: "blocked",
          files: [
            { reason: "open", count: 5, files },
            { reason: "just-saved", count: 2, files: held },
          ],
        },
        "switch",
        "Main",
        "Draft",
      ),
    ).toBe(
      "dohc didn't switch to Main because another program has a (1).md, b c.md, d.md and 2 more files open. 2 other files also stopped it. You're still on Draft. Close the files there, then switch again.",
    );
  });

  it("says a version changed and which file did not", () => {
    expect(unwritten("old-text")).toBe(
      "dohc switched to Main, but couldn't replace held.md, which still has Draft's text. Close any program using it, then switch to Main again to finish.",
    );
    expect(unwritten("new-edit")).toBe(
      "dohc switched to Main, but held.md was saved during the switch. It still has Draft's text with that edit, and dohc may record it in Main. To keep the edit in Draft, copy it there.",
    );
    expect(unwritten("missing")).toBe(
      "dohc switched to Main, but couldn't write held.md. Look for a folder in its place, a full disk or missing access, then switch to Main again to finish.",
    );
    expect(unwritten("old-text", null)).toBe(
      "You're on Main, but dohc couldn't replace held.md, which still has the old text. Close any program using it, then switch to Main again to finish.",
    );
    expect(unwritten("old-text", null, "created")).toBe(
      "Created Main. You're on Main, but dohc couldn't replace held.md, which still has the old text. Close any program using it, then switch to Main again to finish.",
    );
  });
});
