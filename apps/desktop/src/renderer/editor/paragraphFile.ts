import {
  LIVE_MARKDOWN_MAX_BYTES,
  LIVE_MARKDOWN_SEED_MAX_BYTES,
  utf8ByteLength,
} from "@dohc/live-session-contract/limits";
import { sha256 } from "../sha256";

export const REPLY_FORMAT = "dohc.paragraph.v1";
export type Reply = { original: string; reply: string; id: string };

export function paragraphProblem(text: string) {
  if (
    !text.trim() ||
    /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u2028\u2029\uD800-\uDFFF]/u.test(text)
  )
    return "Use one nonempty paragraph without line breaks.";
  const bytes = utf8ByteLength(text);
  if (bytes > LIVE_MARKDOWN_SEED_MAX_BYTES)
    return `This paragraph uses ${bytes} bytes. The limit is ${LIVE_MARKDOWN_SEED_MAX_BYTES} bytes.`;
  return null;
}

export async function readReply(file: File): Promise<Reply> {
  // Bound the read before decoding. The envelope has room for two editor
  // seed paragraphs, including JSON escapes.
  if (file.size > LIVE_MARKDOWN_MAX_BYTES)
    throw Error(
      `This file uses ${file.size} bytes. The limit is ${LIVE_MARKDOWN_MAX_BYTES} bytes.`,
    );
  const invalid = Error("Choose the JSON file made with Save reply in the offline paragraph.");
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
  } catch {
    throw invalid;
  }
  if (
    data?.format !== REPLY_FORMAT ||
    Object.keys(data).length !== 4 ||
    typeof data.id !== "string" ||
    !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(data.id) ||
    typeof data.original !== "string" ||
    typeof data.reply !== "string"
  )
    throw invalid;
  const { original, reply, id } = data;
  const problem = paragraphProblem(original) ?? paragraphProblem(reply);
  if (problem) throw Error(problem);
  return { original, reply, id };
}

export async function returnId(key: string, salt = crypto.randomUUID().replaceAll("-", "")) {
  return `${salt}.${await sha256(salt + key)}`;
}
