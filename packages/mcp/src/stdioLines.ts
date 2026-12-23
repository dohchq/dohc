import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { DATASET_CLI_BASE64_CHARS } from "@dohc/cli/dataset";
import { z } from "zod";

// The SDK's default stdin buffer is 10 MiB. Only a Collection upload can
// exceed it, with room for the JSON-RPC envelope around the encoded file.
export const MAX_UPLOAD_LINE = DATASET_CLI_BASE64_CHARS + 1024 * 1024;
const uploadCall = z.object({
  method: z.literal("tools/call"),
  params: z.object({
    name: z.literal("dohc_dataset"),
    arguments: z.object({ request: z.object({ action: z.literal("upload") }) }),
  }),
});

const EDGE = 512;
const ID = String.raw`"id"\s*:\s*(\d+|"[^"\\]{0,200}")`;
const FIRST = new RegExp(String.raw`^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?${ID}`);
const LAST = new RegExp(String.raw`${ID}\s*(?:,\s*"jsonrpc"\s*:\s*"2\.0"\s*)?\}\s*$`);

/** The id of a message too long to parse, which clients write first or last. */
function messageId(head: string, tail: string): string | number | null {
  const id = FIRST.exec(head)?.[1] ?? LAST.exec(tail)?.[1];
  return id === undefined ? null : (JSON.parse(id) as string | number);
}

/**
 * Splits stdin into messages. One over its limit gets an error reply through
 * `reply` and is dropped, so the server goes on answering the others.
 */
export async function* messageLines(
  input: AsyncIterable<Buffer>,
  reply: (line: string) => void,
): AsyncGenerator<Buffer> {
  let chunks: Buffer[] = [];
  let size = 0;
  let head = "";
  let tail: Buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline + 1;
      const part = chunk.subarray(start, end);
      start = end;
      size += part.length;
      chunks.push(part);
      if (size > MAX_UPLOAD_LINE) {
        // Keep only what names the message. The rest of it is never needed.
        head ||= Buffer.concat(chunks).subarray(0, EDGE).toString("utf8");
        tail = Buffer.concat([tail, part]).subarray(-EDGE);
        chunks = [];
      }
      if (newline === -1) continue;
      const line = Buffer.concat(chunks, chunks.length ? size : 0);
      const length = size;
      const oversized = head !== "";
      const id = oversized ? messageId(head, tail.toString("utf8")) : null;
      chunks = [];
      size = 0;
      head = "";
      tail = Buffer.alloc(0);
      const refuse = (to: string | number | null, limit: number) =>
        reply(
          JSON.stringify({
            jsonrpc: "2.0",
            id: to,
            error: {
              code: -32600,
              message: `This message is ${length} bytes and the limit is ${limit} bytes. Nothing changed. Send less at once.`,
            },
          }) + "\n",
        );
      if (oversized) {
        refuse(id, MAX_UPLOAD_LINE);
        continue;
      }
      if (length > STDIO_DEFAULT_MAX_BUFFER_SIZE) {
        const text = line.toString("utf8");
        let message: unknown;
        try {
          message = JSON.parse(text);
        } catch {
          message = undefined;
        }
        if (!uploadCall.safeParse(message).success) {
          refuse(messageId(text.slice(0, EDGE), text.slice(-EDGE)), STDIO_DEFAULT_MAX_BUFFER_SIZE);
          continue;
        }
      }
      yield line;
    }
  }
}
