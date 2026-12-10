import { describe, expect, it } from "vitest";
import { fitImportMessage, importStopSentence } from "./importStop";
import { SHELL_ERROR_MAX_CHARS } from "./useShellError";

describe("importStopSentence", () => {
  it("says why an import stopped in plain words, never the error code", () => {
    expect(importStopSentence({ file: "two.md", code: "EACCES" })).toBe(
      "dohc does not have permission to read two.md or write to this folder.",
    );
    expect(importStopSentence({ file: "two.md", code: "EPERM" })).toBe(
      "dohc does not have permission to read two.md or write to this folder.",
    );
    expect(importStopSentence({ file: "two.md", code: "ENOSPC" })).toBe("The disk is full.");
    expect(importStopSentence({ file: "two.md", code: "ENOENT" })).toBe(
      "dohc could not find two.md or the destination folder.",
    );
    expect(importStopSentence({ file: "two.md", code: "EIO", detail: "EIO: i/o error" })).toBe(
      "dohc could not copy two.md.",
    );
    expect(importStopSentence({ file: "two.md" })).toBe("dohc could not copy two.md.");
  });
});

describe("fitImportMessage", () => {
  it("shortens the middle so the instruction at the end stays whole", () => {
    const tail = " Import only the files that are still missing.";
    expect(fitImportMessage("Imported a.md.", " short.", tail)).toBe(
      `Imported a.md. short.${tail}`,
    );
    const fitted = fitImportMessage("Imported a.md.", ` ${"x".repeat(600)}`, tail);
    expect(fitted.length).toBe(SHELL_ERROR_MAX_CHARS);
    expect(fitted.endsWith(`…${tail}`)).toBe(true);
    expect(fitted.startsWith("Imported a.md. xxx")).toBe(true);
  });
});
