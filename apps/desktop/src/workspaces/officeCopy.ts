import { fromBufferPromise } from "yauzl";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";

const roots = {
  docx: "word/document.xml",
  xlsx: "xl/workbook.xml",
  pptx: "ppt/presentation.xml",
};

export function officeFormat(path: string) {
  const ext = /\.(docx|xlsx|pptx)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext || isSharedWithMePath(path))
    throw new Error("Choose a Word, Excel or PowerPoint file in your own home.");
  return ext as keyof typeof roots;
}

// Neither the frame nor the renderer supplies the destination. Only accept an
// Office package of the original kind. Inspect the directory without inflating it.
export async function checkOfficePackage(path: string, bytes: Uint8Array) {
  const root = roots[officeFormat(path)];
  if (bytes.byteLength > MAX_VERSIONED_BINARY_FILE_BYTES)
    throw new Error(
      `Editing allows 10 MiB (10,485,760 bytes). This file is ${bytes.byteLength.toLocaleString("en-US")} bytes.`,
    );
  const invalid = "Could not open this Office file. Check the original in its default app.";
  const zip = await fromBufferPromise(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    { lazyEntries: true },
  ).catch(() => {
    throw new Error(invalid);
  });
  try {
    if (zip.entryCount > 4096)
      throw new Error(`Editing allows 4096 archive entries. This file has ${zip.entryCount}.`);
    const seen = new Set<string>();
    let total = 0;
    for await (const item of zip.eachEntry()) {
      if (
        item.isEncrypted() ||
        seen.has(item.fileName) ||
        /(^|\/)vbaProject\.bin$/i.test(item.fileName)
      )
        throw new Error(invalid);
      total += item.uncompressedSize;
      seen.add(item.fileName);
    }
    if (total > 64 * 1024 * 1024)
      throw new Error(`Editing allows 64 MiB uncompressed. This file uses ${total} bytes.`);
    if (!seen.has(root) || !seen.has("[Content_Types].xml")) throw new Error(invalid);
  } finally {
    zip.close();
  }
}
