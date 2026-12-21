import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";

export const MAX_ENGINE_CAPTURE_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_ENGINE_CAPTURE_BINARY_BYTES = MAX_VERSIONED_BINARY_FILE_BYTES;

const BYTES_PER_KB = 1_024;
const BYTES_PER_MB = 1_048_576;

/** A limit in the unit that states it truly: 40 bytes reads as "40 bytes",
 * never as a rounded-up "0.1 MB" the user cannot check. */
export function formatSize(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < BYTES_PER_MB) return `${Math.floor(bytes / BYTES_PER_KB)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

// The largest file a canvas can place: the engine keeps no record of a larger
// one, so a widget could not point to it. Text and other files share one cap.
export const MAX_CANVAS_FILE_BYTES = Math.min(
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
);

// A file's size beside a limit. A size that rounds to the limit shows in bytes.
function sizeOver(bytes: number, limit: number): string {
  const shown = formatSize(bytes);
  return shown === `${(limit / BYTES_PER_MB).toFixed(1)} MB`
    ? `${bytes.toLocaleString("en-US")} bytes`
    : shown;
}

const limitWords = `${MAX_CANVAS_FILE_BYTES / BYTES_PER_MB} MB`;

// The largest file History takes in, text or not.
const MAX_HISTORY_FILE_BYTES = Math.max(
  MAX_ENGINE_CAPTURE_TEXT_BYTES,
  MAX_ENGINE_CAPTURE_BINARY_BYTES,
);

/** A file's size beside the largest file History takes in. */
export function overHistoryLimitWords(bytes: number): string {
  return `${sizeOver(bytes, MAX_HISTORY_FILE_BYTES)}, over the ${MAX_HISTORY_FILE_BYTES / BYTES_PER_MB} MB History can take in`;
}

export function canvasFileTooLargeWords(name: string, bytes: number): string {
  return `${name} is ${sizeOver(bytes, MAX_CANVAS_FILE_BYTES)}, and dohc can place or link files up to ${limitWords}. Make it smaller, then add it.`;
}

// A file too large to place on a canvas or link to. Trying again repeats the
// refusal.
export class WorkFileTooLargeError extends Error {
  constructor(name: string, bytes: number) {
    super(canvasFileTooLargeWords(name, bytes));
    this.name = "WorkFileTooLargeError";
  }
}
