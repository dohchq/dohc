import type { FileWriteResult } from "../server/fileWrites";

/** One upload of a file added to a message: its place in the chat's folder, and the key that makes a retry safe. */
export interface ChatFileUpload {
  readonly path: string;
  readonly requestId: string;
  readonly bytesBase64: string;
}

export const chatFilePath = (folder: string, name: string) =>
  folder === "" ? name : `${folder}/${name}`;

const MAX_NAME = 255;

/**
 * `path` with `id` before its extension, for a file whose name the folder already has. A long name is shortened first,
 * so the new one keeps within the 255 characters a name may have.
 */
export function renamedChatFilePath(path: string, id: string): string {
  const slash = path.lastIndexOf("/") + 1;
  const dot = path.lastIndexOf(".");
  const end = dot > slash ? dot : path.length;
  const extension = path.slice(end);
  const room = MAX_NAME - extension.length - id.length - 1;
  return `${path.slice(0, Math.min(end, slash + room))}-${id}${extension}`;
}

const NAME_TRIES = 3;

/**
 * Saves a file added to a message. A name the folder already has is tried again under a new name and a new key, as the
 * desktop names a pasted picture. `sending` hears each attempt before it goes, so Try again after a lost answer can
 * send that same attempt, which the server answers as it did the first time.
 */
export async function saveChatFile(
  send: (attempt: ChatFileUpload) => Promise<FileWriteResult>,
  first: ChatFileUpload,
  newId: () => string,
  sending: (attempt: ChatFileUpload) => void = () => {},
): Promise<FileWriteResult> {
  let attempt = first;
  for (let tries = 1; ; tries += 1) {
    sending(attempt);
    const result = await send(attempt);
    if (result.ok || result.refusal !== "path-exists" || tries === NAME_TRIES) return result;
    const id = newId();
    attempt = { ...attempt, path: renamedChatFilePath(first.path, id.slice(0, 6)), requestId: id };
  }
}
