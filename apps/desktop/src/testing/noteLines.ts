import * as Y from "yjs";

function isBoundary(insert: unknown): boolean {
  return insert instanceof Y.XmlElement && insert.nodeName === "block";
}

export function appendToLine(doc: Y.Doc, line: number, text: string): void {
  const sequence = doc.getText("sequence");
  let index = 0;
  let seen = 0;
  for (const { insert } of sequence.toDelta() as { insert: unknown }[]) {
    if (isBoundary(insert)) {
      if (seen === line + 1) break;
      seen += 1;
    }
    index += typeof insert === "string" ? insert.length : 1;
  }
  if (seen <= line) throw new Error(`The note has no line ${line + 1}.`);
  sequence.insert(index, text);
}

export function appendParagraph(doc: Y.Doc, text: string): void {
  const sequence = doc.getText("sequence");
  const paragraph = new Y.XmlElement<Record<string, string | string[]>>("block");
  paragraph.setAttribute("type", "paragraph");
  paragraph.setAttribute("path", []);
  doc.transact(() => {
    sequence.insertEmbed(sequence.length, paragraph);
    sequence.insert(sequence.length, text);
  });
}
