import { createHash } from "node:crypto";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { PHONE_THREAD_BLOCKS_MAX, phoneWire } from "@dohc/workspace-contracts/phone-reads";

type ThreadRead = Extract<CliResultByVerb["chat"], { ok: true; thread: unknown }>;

/** The messages in a block of a thread, until it would take more blocks than a phone may name. */
const BLOCK = 32;

const blockSize = (messages: number) => {
  let size = BLOCK;
  while (messages > size * PHONE_THREAD_BLOCKS_MAX) size *= 2;
  return size;
};

/**
 * A thread for a phone, which may already hold most of it. A whole answer tags each block of messages by its content,
 * and a phone that sends back the tags it holds gets only the blocks that differ from them. `read` is what this caller
 * may read now, and a tag is only ever compared with that, so one the phone made up tells it nothing it can't read. No
 * tag it sent is repeated in the answer, which is compressed.
 */
export function threadForPhone(read: ThreadRead, known: readonly string[] | undefined) {
  const { messages } = read;
  const size = blockSize(messages.length);
  const blocks = Array.from({ length: Math.ceil(messages.length / size) }, (_, index) => {
    const block = messages.slice(index * size, (index + 1) * size);
    // 132 bits of the SHA-256.
    const tag = createHash("sha256").update(JSON.stringify(block)).digest("base64url").slice(0, 22);
    return { tag, messages: block };
  });
  if (!known)
    return phoneWire("chatThread", {
      ...read,
      blocks: { size, tags: blocks.map(({ tag }) => tag) },
    });
  const held = new Map(known.map((tag, index) => [tag, index]));
  return phoneWire("chatThreadChanges", {
    ok: true as const,
    thread: read.thread,
    size,
    total: messages.length,
    changed: blocks.map((block) => held.get(block.tag) ?? block),
  });
}
