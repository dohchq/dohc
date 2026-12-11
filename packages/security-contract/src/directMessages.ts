import { isRecord } from "@dohc/workspace-core/records";
import { SHA256_HEX_PATTERN } from "./wirePatterns";

// Direct messages: the wire contract between the relay, the desktop and phone
// apps, and the browser. A conversation is between two accounts on one relay and
// belongs to no workspace. The relay is the only authority; a reader treats a
// response these checks refuse as unreadable, never as a narrower answer.
// Direct message channels between workspace members.

/** The longest message body, in UTF-8 bytes. */
export const DIRECT_MESSAGE_BODY_MAX_BYTES = 16_384;
/** The largest direct message attachment, in bytes (10 MiB, matching workspace chats). */
export const DIRECT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DIRECT_ATTACHMENTS_MAX_PER_MESSAGE = 10;
export const DIRECT_FILENAME_MAX_CHARS = 255;
export const DIRECT_ATTACHMENT_FILENAME_HEADER = "x-dohc-filename";
/** Fallback display body when an attachment-only message has had all its attachments deleted. */
export const DIRECT_ATTACHMENT_REMOVED_BODY = "Attachment removed";
/** The longest preview of a conversation's last message, in code points. */
export const DIRECT_PREVIEW_MAX_CHARS = 200;
/** The most messages one page returns. */
export const DIRECT_PAGE_MAX = 200;
/** The longest a direct activity request waits for a change. */
export const DIRECT_ACTIVITY_MAX_WAIT_MS = 25_000;

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export const DIRECT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
};

/** Infers a DM attachment MIME type from a filename's extension, or `application/octet-stream`. */
export function directMimeForFilename(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const ext = dot > 0 && dot < filename.length - 1 ? filename.slice(dot + 1).toLowerCase() : "";
  return DIRECT_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Sanitizes a raw filename to satisfy `isDirectAttachmentFilename` (allows .md, .pdf, .txt, images, etc.). */
export function sanitizeDirectAttachmentFilename(rawName: string): string | null {
  const leaf = (rawName.split(/[\\/]/u).at(-1) ?? "").replace(CONTROL_CHARS_GLOBAL, "").trim();
  const clipped = [...leaf].slice(0, DIRECT_FILENAME_MAX_CHARS).join("").trim();
  if (!clipped || clipped === "." || clipped === ".." || !isDirectAttachmentFilename(clipped))
    return null;
  return clipped;
}

/** A conversation, message, or attachment id. */
export function isDirectId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/** An account id as the relay holds it: printable, no spaces, at most 256 characters. */
export function isDirectPersonId(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,256}$/u.test(value);
}

/** Words to send: not only spaces, and at most DIRECT_MESSAGE_BODY_MAX_BYTES. */
export function isDirectMessageBody(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    new TextEncoder().encode(value).length <= DIRECT_MESSAGE_BODY_MAX_BYTES
  );
}

export function isDirectAttachmentFilename(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= DIRECT_FILENAME_MAX_CHARS &&
    value.trim() !== "" &&
    !CONTROL_CHARS.test(value) &&
    !/[\\/]/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function isDirectAttachmentMimeType(value: unknown): value is string {
  return typeof value === "string" && value.length <= 127 && MIME_TYPE.test(value);
}

/** Safe inline raster MIME types previewable in DMs once their magic bytes match. */
export const SAFE_RASTER_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const startsAt = (content: Uint8Array, offset: number, expected: readonly number[]) =>
  content.byteLength >= offset + expected.length &&
  expected.every((value, index) => content[offset + index] === value);

/** True only when `mimeType` is a safe DM raster format and `content` matches its magic bytes. */
export function isSafeRasterImage(mimeType: string, content: Uint8Array): boolean {
  if (mimeType === "image/png") return startsAt(content, 0, [137, 80, 78, 71, 13, 10, 26, 10]);
  if (mimeType === "image/jpeg") return startsAt(content, 0, [255, 216, 255]);
  if (mimeType === "image/gif")
    return (
      startsAt(content, 0, [71, 73, 70, 56, 55, 97]) ||
      startsAt(content, 0, [71, 73, 70, 56, 57, 97])
    );
  if (mimeType === "image/webp")
    return startsAt(content, 0, [82, 73, 70, 70]) && startsAt(content, 8, [87, 69, 66, 80]);
  return false;
}

export interface DirectAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  previewable: boolean;
}

/** A person picked from a workspace's member list. `memberId` is `"owner"` for the owner. */
export interface DirectMemberPick {
  workspaceId: string;
  memberId: string;
}

/** The other person in a conversation. `personId` is their account id on this relay. */
export interface DirectPerson {
  personId: string;
  /** The account's name. Null when the account has none, or no longer exists. */
  name: string | null;
  /** True when the viewer blocks this person. */
  blocked: boolean;
}

export interface DirectMessage {
  seq: number;
  messageId: string;
  authorId: string;
  authorName: string | null;
  body: string;
  createdAtMs: number;
  attachments?: DirectAttachment[];
}

export interface DirectConversation {
  conversationId: string;
  /** The other person. */
  person: DirectPerson;
  /** The newest message, its body cut to a preview. A conversation starts with its first message. */
  last: DirectMessage;
  /** Messages from the other person after the viewer's read mark. */
  unread: number;
}

export interface DirectConversationList {
  revision: number;
  conversations: DirectConversation[];
}

export interface DirectMessagePage {
  conversationId: string;
  messages: DirectMessage[];
  /** True when older messages exist before the first one returned. */
  more: boolean;
}

/** What `resolve` answers: the conversation the two already have, or null when none exists yet. */
export interface DirectResolution {
  conversationId: string | null;
  person: DirectPerson;
}

export interface DirectSendResult {
  conversationId: string;
  seq: number;
}

/** The relay paths. `:conversationId` and `:attachmentId` are URL path segments. */
export const DIRECT_ROUTES = {
  /** GET → DirectConversationList. */
  conversations: "/sync/direct/conversations",
  /** POST {person: DirectMemberPick} → DirectResolution. */
  resolve: "/sync/direct/resolve",
  /** POST {conversationId} or {person}, plus {messageId, body} → DirectSendResult. Creates the conversation with its first message. */
  send: "/sync/direct/send",
  /** POST {conversationId} or {person}, plus {messageId, body?, attachmentIds} → DirectSendResult. */
  sendAttached: "/sync/direct/send-attached",
  /** POST raw bytes (headers x-dohc-filename, content-type) → DirectAttachment. */
  uploadAttachment: "/sync/direct/attachments",
  /** DELETE → {ok}. Removes the caller's own staged (unattached) upload. */
  deleteStagedAttachment: "/sync/direct/attachments/:attachmentId",
  /** GET → raw attachment bytes with safe download headers. */
  downloadAttachment: "/sync/direct/conversations/:conversationId/attachments/:attachmentId",
  /** DELETE → {ok}. Removes the uploader's bound attachment and reclaims attachment quota. */
  deleteAttachment: "/sync/direct/conversations/:conversationId/attachments/:attachmentId",
  /** GET ?after=&before=&limit= → DirectMessagePage. */
  messages: "/sync/direct/conversations/:conversationId/messages",
  /** POST {seq} → {ok}. */
  read: "/sync/direct/conversations/:conversationId/read",
  /** POST {blocked} → {ok}. Blocks or unblocks the other person. */
  block: "/sync/direct/conversations/:conversationId/block",
  /** GET ?since=&waitMs= → {revision}. Answers once the account's revision passes `since`, or when the wait ends. */
  activity: "/sync/direct/activity",
} as const;

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isName = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value.length > 0 && value.length <= 200);

/** Short human-readable fallback when a message carries attachments and no text body. */
export function directAttachmentSummary(
  attachments: readonly Pick<DirectAttachment, "filename" | "previewable">[],
): string {
  if (attachments.length === 0) return "";
  if (attachments.length === 1) {
    const [only] = attachments;
    return `${only!.previewable ? "Photo" : "Attachment"}: ${only!.filename}`;
  }
  const allPhotos = attachments.every((entry) => entry.previewable);
  return `${attachments.length} ${allPhotos ? "photos" : "attachments"}`;
}

/** Preview text for a conversation list or notice, falling back to an attachment summary when body is empty. */
export function directMessagePreview(
  message: Pick<DirectMessage, "body" | "attachments">,
  maxChars = DIRECT_PREVIEW_MAX_CHARS,
): string {
  const source =
    message.body.trim() !== ""
      ? message.body
      : directAttachmentSummary(message.attachments ?? []) || DIRECT_ATTACHMENT_REMOVED_BODY;
  return [...source].slice(0, maxChars).join("");
}

/** Suppresses the relay's fallback attachment summary when attachment chips render it directly. */
export function directDisplayBody(message: Pick<DirectMessage, "body" | "attachments">): string {
  const attachments = message.attachments;
  if (
    attachments &&
    attachments.length > 0 &&
    message.body === directAttachmentSummary(attachments)
  )
    return "";
  return message.body;
}

/** Removes a deleted attachment from a message list locally, updating fallback summary text cleanly. */
export function removeDirectAttachment(
  messages: readonly DirectMessage[],
  attachmentId: string,
): DirectMessage[] {
  return messages.map((message) => {
    const prev = message.attachments;
    if (!prev || !prev.some((entry) => entry.attachmentId === attachmentId)) return message;
    const next = prev.filter((entry) => entry.attachmentId !== attachmentId);
    const wasFallback = message.body === "" || message.body === directAttachmentSummary(prev);
    const body = wasFallback
      ? next.length > 0
        ? directAttachmentSummary(next)
        : DIRECT_ATTACHMENT_REMOVED_BODY
      : message.body;
    const { attachments: _removed, ...rest } = message;
    return next.length > 0 ? { ...rest, body, attachments: next } : { ...rest, body };
  });
}

/**
 * The newest seq shown with every message before it, back to the first shown. A send answered after
 * someone else's message took the seq before it leaves a gap; what is past the gap is not read yet.
 */
export function directShownThrough(shown: readonly DirectMessage[]): number {
  let through = shown[0]?.seq ?? 0;
  for (const message of shown.slice(1)) {
    if (message.seq !== through + 1) break;
    through = message.seq;
  }
  return through;
}

/**
 * Merges a page into what is shown, by seq. Seqs count every message, so a
 * newest page that starts past the next seq after the unbroken run shown would
 * leave a gap: it replaces what is shown instead. A sent message already past
 * the gap doesn't count, or a gap wider than a page would never close.
 */
export function mergeDirectPage(
  shown: readonly DirectMessage[],
  page: { readonly messages: readonly DirectMessage[] },
  newest: boolean,
): DirectMessage[] {
  if (page.messages.length === 0) return [...shown];
  if (newest && shown.length > 0 && page.messages[0]!.seq > directShownThrough(shown) + 1)
    return [...page.messages];
  const bySeq = new Map(shown.map((message) => [message.seq, message]));
  for (const message of page.messages) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function parseDirectAttachment(value: unknown): DirectAttachment | null {
  if (
    !isRecord(value) ||
    !isDirectId(value.attachmentId) ||
    !isDirectAttachmentFilename(value.filename) ||
    !isDirectAttachmentMimeType(value.mimeType) ||
    !isCount(value.byteLength) ||
    value.byteLength < 1 ||
    value.byteLength > DIRECT_ATTACHMENT_MAX_BYTES ||
    typeof value.sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(value.sha256) ||
    typeof value.previewable !== "boolean"
  )
    return null;
  return {
    attachmentId: value.attachmentId,
    filename: value.filename,
    mimeType: value.mimeType,
    byteLength: value.byteLength,
    sha256: value.sha256,
    previewable: value.previewable,
  };
}

export function parseDirectPerson(value: unknown): DirectPerson | null {
  if (
    !isRecord(value) ||
    !isDirectPersonId(value.personId) ||
    !isName(value.name) ||
    typeof value.blocked !== "boolean"
  )
    return null;
  return { personId: value.personId, name: value.name, blocked: value.blocked };
}

export function parseDirectMessage(value: unknown): DirectMessage | null {
  if (
    !isRecord(value) ||
    !isCount(value.seq) ||
    value.seq < 1 ||
    !isDirectId(value.messageId) ||
    !isDirectPersonId(value.authorId) ||
    !isName(value.authorName) ||
    typeof value.body !== "string" ||
    !isCount(value.createdAtMs)
  )
    return null;
  let attachments: DirectAttachment[] | undefined;
  if (value.attachments !== undefined) {
    const parsed = parseAll(value.attachments, parseDirectAttachment);
    if (!parsed || parsed.length > DIRECT_ATTACHMENTS_MAX_PER_MESSAGE) return null;
    if (parsed.length > 0) attachments = parsed;
  }
  return {
    seq: value.seq,
    messageId: value.messageId,
    authorId: value.authorId,
    authorName: value.authorName,
    body: value.body,
    createdAtMs: value.createdAtMs,
    ...(attachments ? { attachments } : {}),
  };
}

function parseAll<T>(value: unknown, parse: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const parsed: T[] = [];
  for (const entry of value) {
    const one = parse(entry);
    if (one === null) return null;
    parsed.push(one);
  }
  return parsed;
}

export function parseDirectConversation(value: unknown): DirectConversation | null {
  if (!isRecord(value) || !isDirectId(value.conversationId) || !isCount(value.unread)) return null;
  const person = parseDirectPerson(value.person);
  const last = parseDirectMessage(value.last);
  if (!person || !last) return null;
  return { conversationId: value.conversationId, person, last, unread: value.unread };
}

export function parseDirectConversationList(value: unknown): DirectConversationList | null {
  if (!isRecord(value) || !isCount(value.revision)) return null;
  const conversations = parseAll(value.conversations, parseDirectConversation);
  return conversations ? { revision: value.revision, conversations } : null;
}

export function parseDirectMessagePage(value: unknown): DirectMessagePage | null {
  if (!isRecord(value) || !isDirectId(value.conversationId) || typeof value.more !== "boolean")
    return null;
  const messages = parseAll(value.messages, parseDirectMessage);
  return messages ? { conversationId: value.conversationId, messages, more: value.more } : null;
}

export function parseDirectResolution(value: unknown): DirectResolution | null {
  if (!isRecord(value) || !(value.conversationId === null || isDirectId(value.conversationId)))
    return null;
  const person = parseDirectPerson(value.person);
  return person ? { conversationId: value.conversationId, person } : null;
}

export function parseDirectSendResult(value: unknown): DirectSendResult | null {
  if (!isRecord(value) || !isDirectId(value.conversationId) || !isCount(value.seq) || value.seq < 1)
    return null;
  return { conversationId: value.conversationId, seq: value.seq };
}
