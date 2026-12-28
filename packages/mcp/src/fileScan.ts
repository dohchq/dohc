import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

export interface TextQuery {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
}

export interface TextMatch {
  readonly line: number;
  readonly column: number;
  readonly preview: string;
}

export interface ScanFile {
  readonly path: string;
  readonly absolute: string;
  // Its name says it holds no text, so only its status is read.
  readonly binary: boolean;
}

// What a scan found in one file. `named` is false when its name can't match either.
export interface ScannedFile {
  readonly named: boolean;
  readonly skip?: string;
  readonly matches?: readonly TextMatch[];
}

interface ScanSettings extends TextQuery {
  readonly maxFileBytes: number;
  // Whether a file's path counts as a match too.
  readonly names: boolean;
}

export const BINARY_SKIP = "binary or unsupported text encoding";

export const FILES_PER_BATCH = 128;
const MAX_WORKERS = 8;

// Finds a query in a file's path, and in its text up to `limit` matches.
// Workers run this function from its source, so it may use nothing outside itself.
export function textSearch({ query, regex, caseSensitive }: TextQuery) {
  const previewChars = 200;
  const pattern = regex ? new RegExp(query, `g${caseSensitive ? "" : "i"}`) : null;
  const needle = caseSensitive ? query : query.toLowerCase();
  const fold = (text: string) => (caseSensitive ? text : text.toLowerCase());

  function preview(line: string, matchIndex: number): string {
    if (line.length <= previewChars) return line;
    const start = Math.max(0, matchIndex - 60);
    const end = Math.min(line.length, start + previewChars);
    return `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < line.length ? "..." : ""}`;
  }

  function inPath(path: string): boolean {
    if (!pattern) return fold(path).includes(needle);
    pattern.lastIndex = 0;
    return pattern.test(path);
  }

  function inText(bytes: Buffer, limit: number): TextMatch[] {
    const matches: TextMatch[] = [];
    const text = bytes.toString("utf8");
    // Most files don't hold the query. Skip the line scan when we can.
    if (!pattern && !fold(text).includes(needle)) return matches;

    function add(lineNumber: number, line: string, at: number): boolean {
      return matches.push({ line: lineNumber, column: at + 1, preview: preview(line, at) }) < limit;
    }

    // Stop finding lines once the result is full. A final newline leaves an empty line.
    let start = 0;
    for (let lineNumber = 1; start <= text.length; lineNumber += 1) {
      const newline = text.indexOf("\n", start);
      const end = newline === -1 ? text.length : newline;
      const crlf = newline > start && text[newline - 1] === "\r";
      const line = text.slice(start, crlf ? end - 1 : end);
      start = end + 1;
      // Each match is looked for only once the last one is taken, so a full
      // result stops the search however many more a long line holds.
      if (pattern) {
        pattern.lastIndex = 0;
        for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
          if (!add(lineNumber, line, match.index)) return matches;
          if (match[0].length === 0) pattern.lastIndex += 1;
        }
      } else {
        const haystack = fold(line);
        for (
          let at = haystack.indexOf(needle);
          at !== -1;
          at = haystack.indexOf(needle, at + needle.length)
        ) {
          if (!add(lineNumber, line, at)) return matches;
        }
      }
    }
    return matches;
  }

  return { inPath, inText };
}

// A worker's whole program, run from its source like `textSearch`. It opens
// only the files it is sent and follows the rules of `readEntry` in tools.ts.
function scanWorker(
  { parentPort, workerData }: typeof import("node:worker_threads"),
  { closeSync, lstatSync, openSync, readSync }: typeof import("node:fs"),
  search: typeof textSearch,
) {
  const { settings, probeBytes, binarySkip } = workerData as {
    settings: ScanSettings;
    probeBytes: number;
    binarySkip: string;
  };
  const find = search(settings);
  // How many more matches the search may still need.
  let room = 0;

  function read(absolute: string, size: number): Buffer | null {
    const file = openSync(absolute, "r");
    try {
      let bytes = Buffer.allocUnsafe(Math.min(size, probeBytes));
      let filled = 0;
      while (filled < size) {
        if (filled === bytes.length) {
          const whole = Buffer.allocUnsafe(size);
          bytes.copy(whole);
          bytes = whole;
        }
        const count = readSync(file, bytes, filled, bytes.length - filled, null);
        if (count === 0) break;
        if (bytes.subarray(filled, filled + count).includes(0)) return null;
        filled += count;
      }
      return bytes.subarray(0, filled);
    } finally {
      closeSync(file);
    }
  }

  function scan({ path, absolute, binary }: ScanFile): ScannedFile {
    let info;
    try {
      info = lstatSync(absolute);
    } catch {
      return { named: false, skip: "path not found" };
    }
    if (info.isSymbolicLink()) return { named: false };
    if (!info.isFile()) return { named: false, skip: "not a file or directory" };
    if (settings.names && find.inPath(path)) room -= 1;
    if (room === 0) return { named: true };
    if (info.size > settings.maxFileBytes)
      return { named: true, skip: `file exceeds maxFileBytes (${info.size})` };
    if (binary) return { named: true, skip: binarySkip };
    let bytes;
    try {
      bytes = read(absolute, info.size);
    } catch (error) {
      return { named: true, skip: error instanceof Error ? error.message : "read failed" };
    }
    if (!bytes) return { named: true, skip: binarySkip };
    const matches = find.inText(bytes, room);
    room -= matches.length;
    return { named: true, matches };
  }

  parentPort?.on("message", ({ files, limit }: { files: ScanFile[]; limit: number }) => {
    room = limit;
    let scanned: ScannedFile[] = [];
    for (const file of files) {
      // The search is full by here, so it never looks at the rest.
      const before = room;
      scanned.push(room > 0 ? scan(file) : { named: false });
      if (room === before) continue;
      // This may be all the search still needs, so it never waits for the next file.
      parentPort.postMessage(scanned);
      scanned = [];
    }
    parentPort.postMessage(scanned);
  });
}

// `__name` stands in for the helper tsx adds to functions it compiles.
const workerSource = () =>
  `const __name = (value) => value;
(${scanWorker.toString()})(require("node:worker_threads"), require("node:fs"), ${textSearch.toString()});`;

export interface FileScan {
  // Settles once every worker runs. Never settles if one fails first.
  readonly ready: Promise<unknown>;
  // How many files keep every worker busy, sent `FILES_PER_BATCH` at a time.
  readonly filesAhead: number;
  // Scans files in order until they hold `limit` matches. A file's result
  // rejects if its worker fails, never for the file itself.
  scan(files: readonly ScanFile[], limit: number): Promise<ScannedFile>[];
  stop(): Promise<void>;
}

function startWorker(settings: ScanSettings, probeBytes: number) {
  const worker = new Worker(workerSource(), {
    eval: true,
    execArgv: [],
    workerData: { settings, probeBytes, binarySkip: BINARY_SKIP },
  });
  // A worker answers in the order it got the files.
  const waiting: PromiseWithResolvers<ScannedFile>[] = [];
  let failure: Error | null = null;
  const fail = (error: Error) => {
    failure ??= error;
    for (const file of waiting.splice(0)) file.reject(failure);
  };
  worker.on("message", (scanned: readonly ScannedFile[]) => {
    for (const result of scanned) waiting.shift()?.resolve(result);
  });
  worker.on("error", fail);
  worker.on("exit", () => fail(new Error("file scan stopped")));
  return {
    // A failed worker gets files only when no other is left.
    load: () => (failure ? Infinity : waiting.length),
    online: new Promise((resolve) => worker.once("online", resolve)),
    scan(files: readonly ScanFile[], limit: number) {
      const results = files.map(() => Promise.withResolvers<ScannedFile>());
      if (!failure) worker.postMessage({ files, limit });
      waiting.push(...results);
      if (failure) fail(failure);
      return results.map((result) => result.promise);
    },
    stop: () => worker.terminate(),
  };
}

// Scans files on several threads for one search. They can take a while to
// start, so the search goes on by itself until they are ready.
export function startFileScan(settings: ScanSettings, probeBytes: number): FileScan {
  const size = Math.min(MAX_WORKERS, Math.max(2, Math.floor(availableParallelism() / 2)));
  const workers: ReturnType<typeof startWorker>[] = [];
  let ready: Promise<unknown>;
  try {
    while (workers.length < size) workers.push(startWorker(settings, probeBytes));
    ready = Promise.all(workers.map((worker) => worker.online));
  } catch {
    // The system has no more threads to give, so the search goes on alone.
    ready = new Promise(() => {});
    for (const worker of workers) void worker.stop();
  }
  return {
    ready,
    filesAhead: size * 2 * FILES_PER_BATCH,
    scan: (files, limit) =>
      workers
        .reduce((least, worker) => (worker.load() < least.load() ? worker : least))
        .scan(files, limit),
    async stop() {
      await Promise.all(workers.map((worker) => worker.stop()));
    },
  };
}
