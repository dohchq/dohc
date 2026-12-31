import { orderText } from "./orderText.js";

// One line of salt and checksum and one line of original, one-based slip numbers.
// The return file cannot name a note or supply any of its words.
export const PAPER_FORMAT = "dohc.paper.v2";
export const MAX_SLIPS = 1023; // Two base-32 digits on each square, starting at 1.

export async function readOrder(
  file: File,
  words: string[],
  identity: (salt: string) => Promise<string>,
) {
  // Even all 1,023 slip numbers and the return id fit in 4,200 bytes.
  const limit = 8192;
  if (file.size > limit)
    throw Error(`This file uses ${file.size} bytes. The order limit is ${limit} bytes.`);
  const invalid = Error("Choose the order file made with Save order in your paper copy.");
  let data: string;
  try {
    data = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw invalid;
  }
  const [header, line, ...extra] = data.split(/\r?\n/u);
  const [format, id, ...fields] = header!.split(" ");
  if (format === "dohc.paper.v1")
    throw Error("This order came from an older paper copy. Save a fresh HTML copy and try again.");
  if (
    format !== PAPER_FORMAT ||
    !id ||
    !/^[a-f0-9]{32}\.[a-f0-9]{64}$/u.test(id) ||
    fields.length ||
    extra.length ||
    !line ||
    !/^[1-9]\d{0,3}(?: [1-9]\d{0,3})*$/u.test(line)
  )
    throw invalid;
  const order = line.split(" ").map(Number);
  const count = words.length;
  if (order.length !== count || order.some((n) => n > count) || new Set(order).size !== count)
    throw Error(`This order needs all ${count} slips from this note, each exactly once.`);
  const setId = await identity(id.slice(0, 32));
  if ((await orderText(format, setId, words, order)) !== header + "\n" + line)
    throw Error(
      "The note, paper copy or order has changed. Reopen Pull apart and make a fresh copy.",
    );
  return order;
}
