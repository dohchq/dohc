import { CFB, utils, write } from "@e965/xlsx";
import { expect, it } from "vitest";
import { readOffice } from "./documentOffice";
import { buildStoreZip } from "./zipWriter";

function archive(parts: Record<string, string>) {
  return buildStoreZip(
    Object.entries(parts).map(([path, text]) => ({ path, data: Buffer.from(text) })),
  );
}

it("reads DOCX headings, runs and table cells as text without loading relationships", async () => {
  const bytes = archive({
    "word/document.xml": `<w:document xmlns:w="urn:word"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>West Hall</w:t></w:r></w:p>
      <w:p><w:r><w:t>Look </w:t></w:r><w:hyperlink><w:r><w:t>&lt;here&gt;</w:t></w:r></w:hyperlink></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Doors</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>10:00</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
    "word/_rels/document.xml.rels": "ignored",
  });
  await expect(readOffice("docx", bytes)).resolves.toEqual({
    kind: "word",
    legacy: false,
    blocks: [
      { heading: 2, text: "West Hall" },
      { heading: 0, text: "Look <here>" },
      { rows: [["Doors", "10:00"]] },
    ],
  });
});

it("keeps the paragraph around a DOCX text box and reads only one alternate representation", async () => {
  const box = "<w:txbxContent><w:p><w:r><w:t>Label</w:t></w:r></w:p></w:txbxContent>";
  const bytes = archive({
    "word/document.xml": `<w:document><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>West </w:t>
        <mc:AlternateContent>
          <mc:Choice Requires="wps"><w:drawing>${box}</w:drawing></mc:Choice>
          <mc:Fallback><w:pict>${box}</w:pict></mc:Fallback>
        </mc:AlternateContent>
        <w:t>Hall</w:t></w:r></w:p>
    </w:body></w:document>`,
  });
  await expect(readOffice("docx", bytes)).resolves.toMatchObject({
    kind: "word",
    blocks: [
      { heading: 2, text: "West Hall" },
      { heading: 0, text: "Label" },
    ],
  });
});

it("extracts a Word 97 binary piece table only when the document is unencrypted", async () => {
  const body = "West Hall\rLiz’s prints";
  const doc = Buffer.alloc(4096);
  doc.writeUInt16LE(0xa5ec, 0);
  doc.writeUInt16LE(0xc1, 2);
  doc.writeUInt16LE(0x204, 10);
  doc.writeUInt32LE(body.length, 76);
  doc.writeUInt32LE(21, 0x1a6);
  doc.write(body, 1024, "utf16le");
  const table = Buffer.alloc(4096);
  table.writeUInt8(2, 0);
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(body.length, 9);
  table.writeUInt32LE(1024, 15);
  const file = CFB.utils.cfb_new();
  CFB.utils.cfb_add(file, "WordDocument", doc);
  CFB.utils.cfb_add(file, "1Table", table);
  await expect(readOffice("doc", CFB.write(file, { type: "buffer" }))).resolves.toEqual({
    kind: "word",
    legacy: true,
    blocks: [{ heading: 0, text: "West Hall\nLiz’s prints" }],
  });
  doc.writeUInt16LE(0x304, 10);
  await expect(readOffice("doc", CFB.write(file, { type: "buffer" }))).resolves.toMatchObject({
    kind: "error",
    message: expect.stringMatching(/Password-protected/),
  });
});

it.each(["xls", "xlsx"] as const)(
  "preserves visible sheet order, gaps and literal values for %s",
  async (bookType) => {
    const book = utils.book_new();
    for (const name of ["Orders", "Hidden", "Vendors"])
      utils.book_append_sheet(book, utils.aoa_to_sheet([[name], [false, null, 25]]), name);
    utils.book_set_sheet_visibility(book, 1, 1);
    const bytes = write(book, { bookType, type: "buffer", compression: true, bookSST: true });
    await expect(readOffice(bookType, bytes)).resolves.toEqual({
      kind: "excel",
      sheets: ["Orders", "Vendors"].map((name) => ({
        name,
        columns: 3,
        rows: [[name], ["FALSE", "", "25"]],
      })),
    });
  },
);

it("skips XLS chart sheets without hiding the remaining worksheet", async () => {
  const book = utils.book_new();
  for (const name of ["Chart", "Data"])
    utils.book_append_sheet(book, utils.aoa_to_sheet([[name]]), name);
  const file = CFB.read(write(book, { bookType: "xls", type: "buffer" }), { type: "buffer" });
  const stream: Buffer = CFB.find(file, "/Workbook").content;
  // Change the first BIFF8 worksheet BOF's substream type to a chart.
  const offset = stream.indexOf(Buffer.from("0908100000061000", "hex"));
  expect(offset).toBeGreaterThan(0);
  stream.writeUInt16LE(0x20, offset + 6);
  await expect(readOffice("xls", CFB.write(file, { type: "buffer" }))).resolves.toMatchObject({
    kind: "excel",
    sheets: [{ name: "Data", rows: [["Data"]] }],
  });
});

function spreadsheet(rows: string, target = "/xl/worksheets/sheet1.xml") {
  return archive({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Order" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="${target}"/></Relationships>`,
    "xl/sharedStrings.xml": "<sst><si><t>東京</t><rPh><t>とうきょう</t></rPh></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData>" + rows + "</sheetData></worksheet>",
  });
}

it.each(["./worksheets/sheet1.xml", "/xl/worksheets/sheet1.xml"])(
  "reads XLSX strings without phonetic guides from %s",
  async (target) => {
    const bytes = spreadsheet(
      `<row><c t="s"><v>0</v></c>
      <c t="inlineStr"><is><t>大阪</t><rPh><t>おおさか</t></rPh></is></c></row>`,
      target,
    );
    await expect(readOffice("xlsx", bytes)).resolves.toMatchObject({
      kind: "excel",
      sheets: [{ rows: [["東京", "大阪"]] }],
    });
  },
);

it("keeps a cached zero distinct from missing or empty formula results", async () => {
  const bytes = spreadsheet(`<row r="1"><c r="A1"><f>2-2</f><v>0</v></c>
    <c r="B1"><f>1+1</f></c><c r="D1"><f>1+2</f><v/></c></row>`);
  await expect(readOffice("xlsx", bytes)).resolves.toMatchObject({
    kind: "excel",
    sheets: [{ rows: [["0", null, "", null]] }],
  });
});

it("refuses a sparse outlier before allocating its grid", async () => {
  const bytes = spreadsheet('<row r="1048576"><c r="A1048576"><v>2</v></c></row>');
  await expect(readOffice("xlsx", bytes)).resolves.toMatchObject({
    kind: "error",
    message: expect.stringMatching(/1048576 rows.*20000/),
  });
});

it("rejects an oversized XML part before inflating it", async () => {
  const bytes = archive({ "word/document.xml": "<w:document/>" });
  const central = bytes.indexOf(Buffer.from("504b0102", "hex"));
  bytes.writeUInt16LE(8, central + 10);
  bytes.writeUInt32LE(67108865, central + 24);
  await expect(readOffice("docx", bytes)).resolves.toMatchObject({
    kind: "error",
    message: expect.stringMatching(/67108865 uncompressed bytes.*67108864/),
  });
});

it("refuses an encrypted Office container and malformed XML without exposing raw parser errors", async () => {
  const encrypted = CFB.utils.cfb_new();
  CFB.utils.cfb_add(encrypted, "EncryptedPackage", Buffer.alloc(2048));
  await expect(readOffice("xlsx", CFB.write(encrypted, { type: "buffer" }))).resolves.toMatchObject(
    {
      kind: "error",
      message: expect.stringMatching(/Password-protected/),
    },
  );
  for (const xml of ["<unclosed>", "<!DOCTYPE data><w:document/>"]) {
    await expect(readOffice("docx", archive({ "word/document.xml": xml }))).resolves.toMatchObject({
      kind: "error",
    });
  }
});
