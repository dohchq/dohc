import { describe, expect, it } from "vitest";
import { FILE_KIND_RECORDS, fileDisplayName, fileKindForPath } from "./kinds";

describe("file kind records", () => {
  it("gives each extension one display owner", () => {
    const owners = new Map<string, string>();
    for (const [kind, record] of Object.entries(FILE_KIND_RECORDS)) {
      for (const extension of record.extensions) {
        expect(extension).toBe(extension.toLowerCase());
        expect(
          owners.has(extension),
          `${extension} belongs to both ${owners.get(extension)} and ${kind}`,
        ).toBe(false);
        owners.set(extension, kind);
      }
    }
  });

  it("provides opening, action and reference metadata for every file kind", () => {
    for (const [kind, record] of Object.entries(FILE_KIND_RECORDS)) {
      expect(record.displayKind).toBe(kind);
      expect(record.displayNameRule).toBe(kind === "markdown" ? "stem" : "basename");
      expect(record.opens.surface).toBe("tab");
      expect(record.reference.shape).toBe("workspace-path");
      expect(record.actions).toContain("open");
    }
  });

  it("keeps text reads confined to the existing editors", () => {
    expect(
      Object.values(FILE_KIND_RECORDS)
        .filter((record) => record.opens.content === "text")
        .map((record) => record.displayKind),
    ).toEqual(["markdown", "drawing", "csv", "json", "text", "code"]);
  });

  it("offers document serialization only for the Markdown view", () => {
    for (const record of Object.values(FILE_KIND_RECORDS)) {
      expect((record.actions as readonly string[]).includes("export-html")).toBe(
        record.displayKind === "markdown",
      );
    }
  });

  // The drawing's kind list (ui-review parts/unify.mjs), file kinds only,
  // with its icons as Lucide IDs, and its "Code or text" split so code, data
  // and text files each have a glyph. One name, one glyph: a kind the list
  // names takes that glyph, and a kind it does not name takes the blank page.
  const DRAWING_KINDS: Record<string, string> = {
    Document: "file-text",
    "CSV table": "file-spreadsheet",
    Code: "file-code",
    Data: "file-braces",
    Text: "file-type",
    Sketch: "pen-tool",
    Image: "image",
    Audio: "file-headphone",
    Database: "database",
  };

  it("pins every kind to the drawing's glyph for its name, or to the blank page", () => {
    const records = Object.values(FILE_KIND_RECORDS);
    for (const record of records) {
      expect(record.glyphId, record.displayKind).toBe(DRAWING_KINDS[record.name] ?? "file");
    }
    expect(
      records
        .filter((record) => !(record.name in DRAWING_KINDS))
        .map((record) => record.displayKind),
    ).toEqual(["pdf", "binary"]);
    for (const name of Object.keys(DRAWING_KINDS)) {
      expect(records.map((record) => record.name)).toContain(name);
    }
  });

  it.each([
    ["plan.md", "Document", "file-text"],
    ["rows.csv", "CSV table", "file-spreadsheet"],
    ["main.ts", "Code", "file-code"],
    ["notes.txt", "Text", "file-type"],
    ["server.log", "Text", "file-type"],
    ["config.json", "Data", "file-braces"],
    ["compose.yaml", "Data", "file-braces"],
    ["index.html", "Web page", "globe"],
    ["plan.excalidraw", "Sketch", "pen-tool"],
    ["photo.png", "Image", "image"],
    ["data.sqlite", "Database", "database"],
    ["memo.mp3", "Audio", "file-headphone"],
    ["paper.pdf", "PDF", "file"],
    ["archive.bin", "File", "file"],
  ])("uses the drawing's name and glyph for %s", (path, name, glyphId) => {
    expect(fileKindForPath(path)).toMatchObject({ name, glyphId });
  });

  it.each(["txt", "log"])(
    "uses the text glyph for %s while retaining text loading",
    (extension) => {
      expect(fileKindForPath(`file.${extension}`)).toMatchObject({
        displayKind: "text",
        glyphId: "file-type",
        opens: { content: "text" },
      });
    },
  );

  it.each(["json", "xml", "yaml", "yml", "toml", "ini", "env"])(
    "uses the data glyph for %s while retaining text loading",
    (extension) => {
      expect(fileKindForPath(`file.${extension}`)).toMatchObject({
        displayKind: "json",
        glyphId: "file-braces",
        opens: { content: "text" },
      });
    },
  );

  it.each(["html", "htm"])("uses a web page glyph for %s while staying code", (extension) => {
    expect(fileKindForPath(`file.${extension}`)).toMatchObject({
      displayKind: "code",
      glyphId: "globe",
      opens: { content: "text" },
    });
  });

  it.each(["js", "tsx", "css", "py", "rs", "sh", "sql"])(
    "uses a code glyph for %s while retaining text loading",
    (extension) => {
      expect(fileKindForPath(`file.${extension}`)).toMatchObject({
        displayKind: "code",
        glyphId: "file-code",
        opens: { content: "text" },
      });
    },
  );
});

describe("fileDisplayName", () => {
  it("drops a Document's extension and keeps every other file's whole name", () => {
    expect(fileDisplayName("Trip/Plan.md")).toBe("Plan");
    expect(fileDisplayName("Notes.MARKDOWN")).toBe("Notes");
    expect(fileDisplayName("v1.2 notes.md")).toBe("v1.2 notes");
    expect(fileDisplayName(".md")).toBe(".md");
    expect(fileDisplayName("Trip/Budget.csv")).toBe("Budget.csv");
    expect(fileDisplayName("Sketch.excalidraw")).toBe("Sketch.excalidraw");
    expect(fileDisplayName("Trip/Photos")).toBe("Photos");
  });
});
