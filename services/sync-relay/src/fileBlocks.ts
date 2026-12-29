import { createHash } from "node:crypto";
import type { FileListResult } from "@dohc/workspace-operations/documents";
import {
  PHONE_FILE_BLOCKS_MAX,
  phoneWire,
  type PhoneFilesKnown,
} from "@dohc/workspace-contracts/phone-reads";

type FileList = Extract<FileListResult, { ok: true }> & { settled?: true };
type File = FileList["files"][number];

/**
 * The files a block has on average: about the square root of the list, so naming the blocks a phone holds and sending
 * one of them cost about the same. A list that grows or shrinks keeps the size the phone has until that is over twice too large or small.
 */
function blockSize(files: number, held: number | undefined) {
  let size = 16;
  while (size * size * 4 <= files) size *= 2;
  return held && Number.isInteger(Math.log2(held)) && held >= size / 2 && held <= size * 2
    ? held
    : size;
}

/** Whether a block starts at this file. Its path alone decides, so a file added or removed leaves other blocks be. */
function startsBlock(path: string, size: number) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < path.length; index += 1)
    hash = Math.imul(hash ^ path.charCodeAt(index), 0x01000193);
  return ((hash ^ (hash >>> 15)) & (size - 1)) === 0;
}

/**
 * The file list for a phone, which may already hold most of it. A whole answer tags each block of files by what the
 * phone keeps of them, and a phone that sends back the tags it holds gets only the blocks that differ. `list` is what
 * this caller may read now, and a tag is only ever compared with that, so one the phone made up tells it nothing it
 * can't read. No tag it sent is repeated in the answer, which is compressed.
 */
export function filesForPhone(list: FileList, known: PhoneFilesKnown | undefined) {
  const { files } = list;
  const size = blockSize(files.length, known?.size);
  const cut: File[][] = [];
  for (const file of files) {
    if (cut.length === 0 || startsBlock(file.path, size)) {
      if (cut.length === PHONE_FILE_BLOCKS_MAX) return phoneWire("listFiles", list);
      cut.push([]);
    }
    cut.at(-1)!.push(file);
  }
  const blocks = cut.map((block) => {
    const kept = block.map(({ path, objectId }) => ({ path, objectId }));
    // 132 bits of the SHA-256.
    const tag = createHash("sha256").update(JSON.stringify(kept)).digest("base64url").slice(0, 22);
    return { tag, files: kept };
  });
  const held = new Map(known?.tags.map((tag, index) => [tag, index]));
  if (!blocks.some(({ tag }) => held.has(tag)))
    return phoneWire("listFiles", {
      ...list,
      blocks: {
        size,
        tags: blocks.map(({ tag }) => tag),
        counts: blocks.map((block) => block.files.length),
      },
    });
  return phoneWire("listFilesChanges", {
    ok: true as const,
    size,
    total: files.length,
    changed: blocks.map((block) => held.get(block.tag) ?? block),
    ...(list.settled ? { settled: true as const } : {}),
  });
}
