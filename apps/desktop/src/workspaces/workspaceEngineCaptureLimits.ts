import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";

export const MAX_ENGINE_CAPTURE_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_ENGINE_CAPTURE_BINARY_BYTES = MAX_VERSIONED_BINARY_FILE_BYTES;

// Mirrors MAX_MATERIALIZE_BYTES. A file that outgrew ordinary History can
// still be kept privately without placing a new file in the synced folder.
export const MAX_PRIVATE_PULL_BYTES = 64 * 1024 * 1024;

const BYTES_PER_KB = 1_024;
const BYTES_PER_MB = 1_048_576;

/** A limit in the unit that states it truly: 40 bytes reads as "40 bytes",
 * never as a rounded-up "0.1 MB" the user cannot check. */
export function formatSize(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < BYTES_PER_MB) return `${Math.floor(bytes / BYTES_PER_KB)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

// The ordinary capture limit, also the largest text file a canvas can place.
export const MAX_CANVAS_FILE_BYTES = Math.min(
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
);

// The largest photo, PDF, video or other file a canvas can place in a workspace
// this computer owns. Files above the ordinary limit sync in parts on supporting servers.
export const MAX_LARGE_CANVAS_FILE_BYTES = 64 * BYTES_PER_MB;

// A file's size beside a limit. A size that rounds to the limit shows in bytes.
function sizeOver(bytes: number, limit: number): string {
  const shown = formatSize(bytes);
  return shown === `${(limit / BYTES_PER_MB).toFixed(1)} MB`
    ? `${bytes.toLocaleString("en-US")} bytes`
    : shown;
}

// The largest file History takes in, text or not.
const MAX_HISTORY_FILE_BYTES = Math.max(
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
);

/** A file's size beside the largest file History takes in. */
export function overHistoryLimitWords(bytes: number): string {
  return `${sizeOver(bytes, MAX_HISTORY_FILE_BYTES)}, over the ${MAX_HISTORY_FILE_BYTES / BYTES_PER_MB} MB History can take in`;
}

export function canvasFileTooLargeWords(name: string, bytes: number, text: boolean): string {
  const limit = text ? MAX_CANVAS_FILE_BYTES : MAX_LARGE_CANVAS_FILE_BYTES;
  return `${name} is ${sizeOver(bytes, limit)}, and dohc can place or link ${text ? "text files" : "files"} up to ${limit / BYTES_PER_MB} MB. Make it smaller, then add it.`;
}

/** A sketch file holds its images, so one more can take it past what saves. */
export function sketchTooLargeWords(
  what: "It is" | "The sketch would be",
  bytes: number,
  limit: number,
): string {
  return `This image does not fit. ${what} ${sizeOver(bytes, limit)}, over the ${limit / BYTES_PER_MB} MB a sketch can hold. Make the image smaller, then add it.`;
}

// A file too large to place on a canvas or link to. Trying again repeats the
// refusal.
export class WorkFileTooLargeError extends Error {
  constructor(name: string, bytes: number, text: boolean) {
    super(canvasFileTooLargeWords(name, bytes, text));
    this.name = "WorkFileTooLargeError";
  }
}
