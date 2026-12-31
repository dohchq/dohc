import { posix } from "node:path";
import { CFB, read, SSF, utils, type CellObject } from "@e965/xlsx";
import { SaxesParser } from "saxes";
import WordExtractor from "word-extractor";
import { fromBufferPromise } from "yauzl";
import type { OfficePreview, Sheet, WordBlock } from "../ipc/documentPreview";

class PreviewError extends Error {}

function limit(used: number, maximum: number, unit: string) {
  if (used > maximum)
    throw new PreviewError(`This file needs ${used} ${unit}. Preview allows ${maximum}.`);
}

const protectedFile = "Password-protected files need to be opened in their original app.";
const invalid = "This document could not be read. Check the original file.";

// Read only parts that supply text. No relationship can cause a disk or
// network read. yauzl also checks the inflated length against the directory.
async function xmlParts(bytes: Buffer, format: "docx" | "xlsx" | "pptx") {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true });
  const parts = new Map<string, string>();
  const wanted = {
    pptx: /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/[^/]+\.xml)$/,
    docx: /^word\/(document|styles)\.xml$/,
    xlsx: /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/,
  }[format];
  let total = 0;
  try {
    limit(zip.entryCount, 4096, "archive entries");
    for await (const item of zip.eachEntry()) {
      if (!wanted.test(item.fileName)) continue;
      if (item.isEncrypted()) throw new PreviewError(protectedFile);
      if (parts.has(item.fileName)) throw new PreviewError(invalid);
      total += item.uncompressedSize;
      limit(total, 64 * 1024 * 1024, "uncompressed bytes");
      const stream = await zip.openReadStreamPromise(item);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const encoding = body[0] === 0xff && body[1] === 0xfe ? "utf16le" : "utf8";
      parts.set(item.fileName, body.toString(encoding));
    }
    return parts;
  } finally {
    zip.close();
  }
}

type Attributes = Record<string, string>;
function xml(
  part: string | undefined,
  open: (name: string, attributes: Attributes, depth: number) => void,
  text?: (value: string) => void,
  close?: (name: string) => void,
) {
  if (part === undefined) throw new PreviewError(invalid);
  const parser = new SaxesParser({ xmlns: false });
  let depth = 0;
  let skip = 0;
  const alternatives: boolean[] = [];
  parser.on("doctype", () => {
    throw new PreviewError(invalid);
  });
  parser.on("opentag", (tag) => {
    limit(++depth, 256, "nested XML elements");
    if (skip) return;
    const name = tag.name.slice(tag.name.indexOf(":") + 1);
    // Ignore phonetic guides and all but the first rendering of alternate content.
    if (name === "AlternateContent") alternatives.push(false);
    const branch = alternatives.length && (name === "Choice" || name === "Fallback");
    if (name === "rPh" || (branch && alternatives.at(-1))) {
      skip = depth;
      return;
    }
    if (branch) alternatives[alternatives.length - 1] = true;
    open(name, tag.attributes, depth);
  });
  parser.on("closetag", (tag) => {
    if (skip) {
      if (depth === skip) skip = 0;
    } else {
      const name = tag.name.slice(tag.name.indexOf(":") + 1);
      if (name === "AlternateContent") alternatives.pop();
      close?.(name);
    }
    depth--;
  });
  if (text) {
    const readText = (value: string) => {
      if (!skip) text(value);
    };
    parser.on("text", readText);
    parser.on("cdata", readText);
  }
  parser.write(part).close();
}

// Keep the canvas preview lightweight. Use presentation order, not ZIP order.
// Only slide text is visible here. Speaker notes remain in the editor.
function presentation(parts: Map<string, string>): OfficePreview {
  const paths = new Map<string, string>();
  xml(parts.get("ppt/_rels/presentation.xml.rels"), (name, a) => {
    if (name === "Relationship" && a.TargetMode !== "External" && a.Type?.endsWith("/slide")) {
      paths.set(a.Id, posix.resolve("/ppt", a.Target).slice(1));
    }
  });
  const slides: string[] = [];
  const seen = new Set<string>();
  let length = 0;
  // Section lists also have sldId nodes. Only the presentation's own list
  // defines slide order and carries relationships to the slide parts.
  let inSlideList = false;
  xml(parts.get("ppt/presentation.xml"), (name, a, depth) => {
    if (depth === 2) inSlideList = name === "sldIdLst";
    if (!inSlideList || depth !== 3 || name !== "sldId") return;
    const path = paths.get(a["r:id"]);
    if (!path?.startsWith("ppt/slides/") || seen.has(path)) throw new PreviewError(invalid);
    seen.add(path);
    let body = "";
    let reading = false;
    xml(
      parts.get(path),
      (tag) => {
        if (tag === "t") reading = true;
      },
      (value) => {
        if (reading) body += value;
      },
      (tag) => {
        if (tag === "t") reading = false;
        if (tag === "p" || tag === "br") body += "\n";
      },
    );
    length += body.length;
    limit(length, 4000000, "characters");
    slides.push(body.trim());
  });
  if (!slides.length) throw new PreviewError("This presentation has no slides.");
  return { kind: "slides", slides };
}

function headingLevel(name: string) {
  if (/^title$/i.test(name)) return 1;
  return Math.min(6, Number(/^heading\s*([1-9])$/i.exec(name)?.[1] ?? 0));
}

function wordDocument(parts: Map<string, string>): OfficePreview {
  const styles = new Map<string, number>();
  let style = "";
  if (parts.has("word/styles.xml"))
    xml(parts.get("word/styles.xml"), (name, attrs) => {
      if (name === "style") style = attrs["w:styleId"];
      if (style && name === "name") styles.set(style, headingLevel(attrs["w:val"]));
    });

  const blocks: WordBlock[] = [];
  let reading = false;
  const paragraphs: { text: string; heading: number }[] = [];
  let tableDepth = 0;
  let rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let cellCount = 0;
  let length = 0;
  xml(
    parts.get("word/document.xml"),
    (name, attrs) => {
      if (name === "p") {
        const paragraph = { text: "", heading: 0 };
        paragraphs.push(paragraph);
        if (!tableDepth) blocks.push(paragraph);
      }
      const paragraph = paragraphs.at(-1);
      if (paragraph && name === "pStyle") {
        const id = attrs["w:val"];
        paragraph.heading = styles.get(id) || headingLevel(id);
      }
      if (paragraph && name === "outlineLvl" && /^[0-5]$/.test(attrs["w:val"]))
        paragraph.heading = Number(attrs["w:val"]) + 1;
      if (name === "t") reading = true;
      if (paragraph && name === "tab") paragraph.text += "\t";
      if (paragraph && (name === "br" || name === "cr")) paragraph.text += "\n";
      if (name === "tbl" && ++tableDepth === 1) rows = [];
      if (tableDepth === 1 && name === "tr") row = [];
      if (tableDepth === 1 && name === "tc") cell = "";
    },
    (value) => {
      const paragraph = paragraphs.at(-1);
      if (reading && paragraph) paragraph.text += value;
    },
    (name) => {
      if (name === "t") reading = false;
      if (name === "p") {
        const paragraph = paragraphs.pop()!;
        length += paragraph.text.length;
        limit(length, 4000000, "characters");
        if (tableDepth) cell += (cell ? "\n" : "") + paragraph.text;
      }
      if (tableDepth === 1 && name === "tc") {
        limit(++cellCount, 20000, "table cells");
        row.push(cell);
      }
      if (tableDepth === 1 && name === "tr" && row.length) rows.push(row);
      if (name === "tbl" && --tableDepth === 0) blocks.push({ rows });
      limit(blocks.length, 10000, "paragraphs and tables");
    },
  );
  if (!blocks.length) throw new PreviewError("This document has no text to preview.");
  return { kind: "word", legacy: false, blocks };
}

function workbook() {
  const sheets: Sheet[] = [];
  let cells = 0;
  let length = 0;
  function addSheet(name: string) {
    limit(sheets.length + 1, 128, "sheets");
    limit(name.length, 255, "characters in a sheet name");
    const sheet: Sheet = { name, columns: 0, rows: [] };
    sheets.push(sheet);
    return (r: number, c: number, value: string | null) => {
      if (value === "") return;
      if (!Number.isSafeInteger(r) || !Number.isSafeInteger(c) || r < 0 || c < 0)
        throw new PreviewError(invalid);
      limit(r + 1, 20000, "rows");
      limit(c + 1, 256, "columns");
      const columns = Math.max(sheet.columns, c + 1);
      const rows = Math.max(sheet.rows.length, r + 1);
      cells += columns * rows - sheet.columns * sheet.rows.length;
      length += value?.length ?? 0;
      limit(cells, 120000, "grid cells");
      limit(length, 4000000, "characters");
      sheet.columns = columns;
      while (sheet.rows.length < rows) sheet.rows.push([]);
      const row = sheet.rows[r];
      while (row.length <= c) row.push("");
      row[c] = value;
    };
  }
  function finish(): OfficePreview {
    if (!sheets.length) throw new PreviewError("This workbook has no visible sheets.");
    return { kind: "excel", sheets };
  }
  return { addSheet, finish };
}

function binaryWorkbook(bytes: Buffer): OfficePreview {
  const book = read(bytes, { type: "buffer", cellHTML: false, bookVBA: false });
  const result = workbook();
  for (const [index, name] of book.SheetNames.entries()) {
    if (book.Workbook?.Sheets?.[index]?.Hidden) continue;
    const sheet = book.Sheets[name];
    if (!sheet || (sheet["!type"] && sheet["!type"] !== "sheet")) continue;
    const write = result.addSheet(name);
    for (const key of Object.keys(sheet)) {
      if (!/^[A-Z]+[0-9]+$/.test(key)) continue;
      const cell: CellObject = sheet[key];
      const { r, c } = utils.decode_cell(key);
      const empty = cell.v == null || cell.v === "";
      write(r, c, empty && cell.f != null ? null : utils.format_cell(cell));
    }
  }
  return result.finish();
}

// In OOXML, <f> without a saved <v> is different from a saved zero.
// Reading the elements directly also avoids loading embedded workbook parts.
function xmlWorkbook(parts: Map<string, string>): OfficePreview {
  const strings: string[] = [];
  let reading = false;
  let current = "";
  if (parts.has("xl/sharedStrings.xml"))
    xml(
      parts.get("xl/sharedStrings.xml"),
      (name) => {
        if (name === "si") current = "";
        if (name === "t") reading = true;
      },
      (value) => {
        if (reading) current += value;
      },
      (name) => {
        if (name === "t") reading = false;
        if (name === "si") strings.push(current);
      },
    );

  const formats = new Map<string, string>();
  const styles: (number | string)[] = [];
  let cellStyles = false;
  if (parts.has("xl/styles.xml"))
    xml(
      parts.get("xl/styles.xml"),
      (name, attrs) => {
        if (name === "numFmt") formats.set(attrs.numFmtId, attrs.formatCode);
        if (name === "cellXfs") cellStyles = true;
        if (cellStyles && name === "xf")
          styles.push(formats.get(attrs.numFmtId) ?? Number(attrs.numFmtId));
      },
      undefined,
      (name) => {
        if (name === "cellXfs") cellStyles = false;
      },
    );

  const relationships = new Map<string, string>();
  xml(parts.get("xl/_rels/workbook.xml.rels"), (name, attrs) => {
    if (name !== "Relationship" || attrs.TargetMode === "External") return;
    relationships.set(attrs.Id, posix.resolve("/xl", attrs.Target).slice(1));
  });
  const result = workbook();
  let date1904 = false;
  xml(parts.get("xl/workbook.xml"), (name, attrs) => {
    if (name === "workbookPr") date1904 = /^(1|true)$/.test(attrs.date1904);
    if (name !== "sheet" || (attrs.state && attrs.state !== "visible")) return;
    const path = relationships.get(attrs["r:id"]);
    if (!path?.startsWith("xl/worksheets/")) return;
    const write = result.addSheet(attrs.name);
    let row = -1;
    let column = -1;
    let value = "";
    let formula = false;
    let type = "";
    let style = 0;
    xml(
      parts.get(path),
      (tag, a) => {
        if (tag === "row") {
          row = a.r ? Number(a.r) - 1 : row + 1;
          column = -1;
        }
        if (tag === "c") {
          column = a.r ? utils.decode_cell(a.r).c : column + 1;
          type = a.t;
          style = Number(a.s);
          value = "";
          formula = false;
        }
        if (tag === "f") formula = true;
        if (tag === "v" || tag === "t") reading = true;
      },
      (v) => {
        if (reading) value += v;
      },
      (tag) => {
        if (tag === "v" || tag === "t") reading = false;
        if (tag !== "c") return;
        if (value === "") return write(row, column, formula ? null : "");
        if (type === "s") value = strings[Number(value)] ?? "";
        if (type === "b") value = /^(1|true)$/.test(value) ? "TRUE" : "FALSE";
        const format = styles[style];
        if ((!type || type === "n") && format && Number.isFinite(Number(value))) {
          try {
            value = SSF.format(format, Number(value), { date1904 });
          } catch {
            // A custom format can be unsupported. Keep the stored value.
          }
        }
        write(row, column, value);
      },
    );
  });
  return result.finish();
}

export async function readOffice(format: string, bytes: Buffer): Promise<OfficePreview> {
  try {
    const ole = bytes.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1";
    if (ole) {
      // OLE readers allocate buffers for the sector tables before reading them.
      const shift = bytes.readUInt16LE(30);
      const sectors = bytes.length / 2 ** shift;
      if (
        (shift !== 9 && shift !== 12) ||
        bytes.readUInt16LE(32) !== 6 ||
        [44, 64, 72].some((offset) => bytes.readUInt32LE(offset) > sectors)
      )
        throw new PreviewError(invalid);
      if (bytes.includes(Buffer.from("EncryptedPackage\0", "utf16le")))
        throw new PreviewError(protectedFile);
    }
    if (format === "doc" && ole) {
      // word-extractor ignores fEncrypted in the WordDocument FibBase.
      const stream: Buffer | undefined = CFB.find(
        CFB.read(bytes, { type: "buffer" }),
        "/WordDocument",
      )?.content;
      if (stream && stream.readUInt16LE(10) & 0x100) throw new PreviewError(protectedFile);
      const doc: { getBody(options: { filterUnicode: boolean }): string } =
        await new WordExtractor().extract(bytes);
      const text = doc.getBody({ filterUnicode: false }).trim();
      if (!text) throw new PreviewError("This document has no text to preview.");
      limit(text.length, 4000000, "characters");
      return { kind: "word", legacy: true, blocks: [{ text, heading: 0 }] };
    }
    if (format === "xls" && ole) return binaryWorkbook(bytes);
    if (format === "docx") return wordDocument(await xmlParts(bytes, format));
    if (format === "xlsx") return xmlWorkbook(await xmlParts(bytes, format));
    if (format === "pptx") return presentation(await xmlParts(bytes, format));
    throw new PreviewError(invalid);
  } catch (error) {
    const message =
      error instanceof PreviewError
        ? error.message
        : error instanceof Error && /password|encrypted/i.test(error.message)
          ? protectedFile
          : invalid;
    return { kind: "error", message };
  }
}
