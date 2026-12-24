import { domainToUnicode } from "node:url";
import { scanChatLinks } from "@dohc/workspace-contracts/chat-mentions";
import { hiddenFile } from "./accountFeed";

export const APNS_PAYLOAD_MAX_BYTES = 4096;
/** The most a Web Push message holds before encryption. A push service takes 4,096 bytes after it. */
export const PUSH_CLEAR_MAX_BYTES = 3072;
/** Gives an alert its Reply field on an iPhone (apps/mobile/src/push/alertReply.ts). Older apps ignore it. */
export const QUESTION_CATEGORY = "dohc.question";

const SCHEME_URL = /[a-z][a-z0-9+.-]{0,31}:\/\/\S*/giu;
const BARE_URL =
  /(?<![\p{L}\p{N}_-])(?:[^\s/?#@[\]]{1,64}@)?((?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,63}|localhost|\[[0-9a-f:.]{2,45}\]|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]\S*)?/giu;
const BARE_LINK_PATH = /(?<![\w/])\/l\/[A-Za-z0-9_-]+\S*/gu;
const UNSCANNED_FILE_LINK = /@\[[^\]\r\n]*\]?/gu;

const escapedJsonBytes = (point: string) => Buffer.byteLength(JSON.stringify(point)) - 2;

const urlHost = (url: string) => {
  const host = URL.parse(url)?.hostname ?? "";
  return domainToUnicode(host) || host || "a link";
};

function withholdMarkdownLinkTargets(text: string): string {
  const opener = /!?\[([^[\]\r\n]*)\]\(/gu;
  let kept = "";
  let at = 0;
  for (let found = opener.exec(text); found; found = opener.exec(text)) {
    let end = opener.lastIndex;
    for (let depth = 1; depth > 0 && end < text.length && !"\r\n".includes(text[end]!); end++) {
      if (text[end] === "\\" && !"\r\n".includes(text[end + 1] ?? "\n")) end++;
      else depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
    }
    kept += text.slice(at, found.index) + found[1];
    at = opener.lastIndex = end;
  }
  return kept + text.slice(at);
}

export function apnsText(message: string): string {
  const points = [...message.toWellFormed()];
  const body = points.slice(0, APNS_PAYLOAD_MAX_BYTES).join("");
  let text = "";
  let at = 0;
  const { files, works } = scanChatLinks(body);
  for (const link of [...files, ...works].sort((a, b) => a.start - b.start)) {
    const name =
      "path" in link
        ? hiddenFile(link.path)
          ? "a file"
          : link.path.split("/").at(-1) || "a file"
        : "a link";
    text += body.slice(at, link.start) + name;
    at = link.end;
  }
  text += body.slice(at);
  const cleaned = withholdMarkdownLinkTargets(text.replace(UNSCANNED_FILE_LINK, "a file"))
    .replace(SCHEME_URL, urlHost)
    .replace(BARE_URL, (_match, host: string) => host)
    .replace(BARE_LINK_PATH, "a link")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d{1,9}[.)])\s+/gmu, "")
    .replace(/(\*\*|__|~~)(.+?)\1/gu, "$2")
    .replace(/`+/gu, "")
    .replace(/[\p{Cc}\p{Cf}<>]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return points.length > APNS_PAYLOAD_MAX_BYTES ? `${cleaned}…` : cleaned;
}

/** The payload whole, or with as much of its body as fits. */
function fittingPayload(body: string, maxBytes: number, build: (body: string) => string): string {
  const whole = build(body);
  if (Buffer.byteLength(whole) <= maxBytes) return whole;
  let room = maxBytes - Buffer.byteLength(build("…"));
  let kept = "";
  for (const point of body) {
    room -= escapedJsonBytes(point);
    if (room < 0) break;
    kept += point;
  }
  const payload = build(`${kept}…`);
  if (Buffer.byteLength(payload) > maxBytes) throw new RangeError("Phone alert too large");
  return payload;
}

/** What the Android app shows and opens. `tag` and `seq` decide which alert replaces which. */
export function androidPayload(input: {
  title: string;
  body: string;
  tag: string;
  seq: number;
  sound: boolean;
  data: Record<string, string | number>;
}): string {
  const { title, tag, seq, sound, data } = input;
  return fittingPayload(input.body, PUSH_CLEAR_MAX_BYTES, (body) =>
    JSON.stringify({ title, body, tag, seq, sound, ...data }),
  );
}

export function apnsPayload(input: {
  title: string;
  body: string;
  threadKey: string;
  sound?: boolean;
  category?: string;
  data: Record<string, string | number>;
}): string {
  return fittingPayload(input.body, APNS_PAYLOAD_MAX_BYTES, (body) =>
    JSON.stringify({
      aps: {
        alert: { title: input.title, body },
        ...(input.sound === false ? {} : { sound: "default" }),
        "thread-id": input.threadKey,
        ...(input.category === undefined ? {} : { category: input.category }),
      },
      ...input.data,
    }),
  );
}
