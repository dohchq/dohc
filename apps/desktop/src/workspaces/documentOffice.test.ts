import { CFB, utils, write } from "@e965/xlsx";
import { expect, it } from "vitest";
import { readOffice } from "./documentOffice";
import { buildStoreZip } from "./zipWriter";

function archive(parts: Record<string, string>) {
  return buildStoreZip(
    Object.entries(parts).map(([path, text]) => ({ path, data: Buffer.from(text) })),
  );
}

it("shows slide paragraphs in deck order without including speaker notes or unlisted slides", async () => {
  const deck = archive({
    "ppt/presentation.xml":
      '<p:presentation><p:sldIdLst><p:sldId id="257" r:id="second"/><p:sldId id="256" r:id="first"/></p:sldIdLst><p:extLst><p:ext><p14:sectionLst><p14:section><p14:sldIdLst><p14:sldId id="256"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":
      '<Relationships><Relationship Id="first" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="second" Type="x/slide" Target="slides/slide2.xml"/></Relationships>',
    "ppt/slides/slide1.xml": "<p:sld><a:p><a:t>June</a:t></a:p></p:sld>",
    "ppt/slides/slide2.xml":
      "<p:sld><a:p><a:t>May </a:t><a:t>notes</a:t></a:p><a:p><a:t>Supplies</a:t></a:p></p:sld>",
    "ppt/slides/slide3.xml": "<p:sld><a:t>Old</a:t></p:sld>",
    "ppt/notesSlides/notesSlide1.xml": "<p:notes><a:t>Private</a:t></p:notes>",
  });
  expect(await readOffice("pptx", deck)).toEqual({
    kind: "slides",
    slides: ["May notes\nSupplies", "June"],
  });
});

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

function spreadsheet(rows: string, target = "/xl/worksheets/sheet1.xml") {
  return archive({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Order" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="${target}"/></Relationships>`,
    "xl/sharedStrings.xml": "<sst><si><t>東京</t><rPh><t>とうきょう</t></rPh></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData>" + rows + "</sheetData></worksheet>",
  });
}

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
