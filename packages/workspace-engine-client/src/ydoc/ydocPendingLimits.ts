// The renderer and main bound the originals they retain separately, across
// IPC. A pending-edit list bounds the edits it holds, in base64 wire units,
// whether one session keeps it or a restart-safe owner shares it.
export const YDOC_PENDING_MAX_BYTES = 32 * 1024 * 1024;
export const YDOC_PENDING_MAX_RECORDS = 4096;
