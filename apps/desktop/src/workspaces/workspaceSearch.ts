import { hasIgnoredSegment, isSharedWithMePath, validateUserReadPath } from "@dohc/workspace-core";
// The engine path floor is a CROSS-PROCESS security contract, not engine
// state: it has a deliberate Rust twin at crates/dohc-engine-files/src/policy.rs
// so a relay and a desktop cannot disagree about which paths hold secrets.
// It is imported directly rather than routed through the daemon because it is
// a pure string decision on fail-closed paths, called up to ~2,000 times per
// interaction here -- an RPC would add a failure mode where today there is none.
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { SEARCH_EVENT_MAX_ENTRIES, SEARCH_EVENT_MAX_PREVIEW_CHARS } from "../ipc/channels";

// Phase E5.0 content-search engine: spawns the bundled ripgrep
// (@vscode/ripgrep — the exact engine VS Code uses) rooted at the real
// workspace root, parses its --json event stream line-by-line, and forwards
// bounded result batches to a callback. No shell is ever involved: the query
// travels as one argv element after `--`, so it can never read as a flag or
// be interpreted by /bin/sh.
//
// WSL/process safety: every child this module spawns is tracked by handle.
// A new search, an explicit cancel, the renderer going away, and app quit
// each kill the specific tracked child — never a pattern kill.

const SEARCH_MAX_TOTAL_MATCHES = 2000;
const SEARCH_MAX_MATCHES_PER_FILE = 200;
const SEARCH_BATCH_FLUSH_MS = 30;
const SEARCH_MAX_FILESIZE = "2M";
const SEARCH_TERMINATION_GRACE_MS = 1_000;
const SEARCH_TERMINATION_FINAL_MS = 1_000;

export interface WorkspaceSearchRequest {
  query: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  includeGlob?: string;
  excludeGlob?: string;
}

export function mountScopedIncludeGlob(userGlob: string | undefined): string | null {
  if (!userGlob || userGlob.trim().length === 0) return "shared-with-me/**";
  const glob = userGlob.trim();
  // Projection-targeting globs pass through with the PREFIX normalized to
  // the on-disk casing: rg glob matching is byte-wise, so a case-variant
  // "Shared-With-Me/**" would otherwise match nothing.
  if (isSharedWithMePath(glob)) {
    const segments = glob.split("/");
    segments[0] = "shared-with-me";
    return segments.join("/");
  }
  if (!glob.includes("/")) return `shared-with-me/**/${glob}`;
  // A leading "**/" floats like a basename glob (gitignore semantics: not
  // root-anchored), so "**/*.md" Does match mounted files — scope it under
  // the projection instead of skipping the pass.
  if (glob.startsWith("**/")) return `shared-with-me/${glob}`;
  return null;
}

export interface SearchResultEntry {
  // Workspace-relative, forward-slashed, validateUserReadPath-clean.
  path: string;
  // 1-based line and column (column in characters into the full line).
  line: number;
  column: number;
  // The matched line, trimmed of its newline and bounded to
  // SEARCH_EVENT_MAX_PREVIEW_CHARS — windowed around the match when the line is
  // longer, with matchStart/matchEnd re-based into the window. The renderer
  // highlights with these offsets and never re-executes the pattern.
  preview: string;
  matchStart: number;
  matchEnd: number;
}

export interface SearchBatch {
  searchId: string;
  entries: SearchResultEntry[];
  done: boolean;
  limitHit: boolean;
  notice?: string;
}

// Build the rg arguments with structured --json output, the always-on
// exclusions (defense in depth beyond
// rg's own gitignore handling; `**/` so a nested .git/.dohc prunes too), the
// file-size and per-file caps, and the `--` terminator so the user's query is
// always a pattern, never a flag. --no-ignore + --hidden make search results
// agree with the explorer tree, which lists dotfiles and ignores only the
// reserved segments.
//
// GLOB ORDER IS LOAD-BEARING: rg glob precedence is last-match-wins, so the
// built-in exclusions are appended after the user's include/exclude globs.
// With them first, includeGlob '**/.git/**' (or even a benign '*') would
// re-include reserved-segment content — .git/config routinely carries
// credential tokens in https remote URLs. toSearchEntries re-checks every
// emitted path against hasIgnoredSegment as the engine-level backstop.
export function buildRipgrepArgs(request: WorkspaceSearchRequest): string[] {
  const args = [
    "--json",
    "--no-config",
    "--no-ignore",
    "--no-ignore-messages",
    "--hidden",
    "--max-filesize",
    SEARCH_MAX_FILESIZE,
    "--max-count",
    String(SEARCH_MAX_MATCHES_PER_FILE),
  ];
  args.push(request.caseSensitive ? "--case-sensitive" : "--ignore-case");
  if (request.wholeWord) args.push("--word-regexp");
  if (!request.regex) args.push("--fixed-strings");
  if (request.includeGlob) args.push("-g", request.includeGlob);
  if (request.excludeGlob) args.push("-g", `!${request.excludeGlob}`);
  // Built-in exclusions last (after every user glob): last-match-wins keeps
  // them authoritative no matter what the user typed.
  args.push("-g", "!**/.dohc/**", "-g", "!**/.git/**", "-g", "!**/node_modules/**");
  // Secret floor: `.env`-style paths never surface search snippets —
  // the same classifyEngineFilePath floor the engine enforces, expressed as
  // rg globs (case-insensitive to match the floor's lowercase rule) plus the
  // toSearchEntries backstop below. A glob can't spare `.env.example` from
  // `.env.*`, so the backstop alone drops `.env.local` and its kin.
  args.push("--iglob", "!**/*.env", "--iglob", "!**/.env/**");
  // Explicitly search the root. With no path, rg treats an empty folder as an error.
  args.push("--", request.query, ".");
  return args;
}

// One rg --json "match" event (the fields this module consumes). lines.text
// is absent for non-UTF8 lines (rg sends base64 `bytes` instead) — those are
// skipped: a preview that can't render as text isn't a useful result.
interface RgSubmatch {
  start?: unknown;
  end?: unknown;
}
interface RgMatchData {
  path?: { text?: unknown };
  lines?: { text?: unknown };
  line_number?: unknown;
  submatches?: unknown;
}

// Parses one stdout line; returns the match data or null for every other
// event type (begin/end/summary/context) and for malformed JSON.
export function parseRipgrepLine(line: string): RgMatchData | null {
  if (line.length === 0) return null;
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof event !== "object" || event === null) return null;
  const typed = event as { type?: unknown; data?: unknown };
  if (typed.type !== "match") return null;
  if (typeof typed.data !== "object" || typed.data === null) return null;
  return typed.data as RgMatchData;
}

// rg reports submatch offsets in bytes into the line; previews are sliced in
// CHARACTERS. Convert via the UTF-8 byte prefix (multi-byte text stays honest
// instead of off-by-N). The line's buffer is computed once by the caller —
// a long line can carry hundreds of submatches, and re-encoding it per
// submatch was a measurable main-process hot spot on prose fixtures.
export function byteToCharOffset(line: string, bytes: Buffer, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  if (byteOffset >= bytes.length) return line.length;
  if (bytes.length === line.length) return byteOffset;
  return bytes.subarray(0, byteOffset).toString("utf8").length;
}

export function toSearchEntries(data: RgMatchData): SearchResultEntry[] {
  const rawPath = data.path?.text;
  const rawLine = data.lines?.text;
  const lineNumber = data.line_number;
  if (typeof rawPath !== "string" || typeof rawLine !== "string") return [];
  if (typeof lineNumber !== "number" || !Number.isInteger(lineNumber) || lineNumber < 1) {
    return [];
  }
  // Read-side validation: search is a read surface, so mounted shares
  // (shared-with-me/) are searchable; every other guard is identical to the
  // write validator.
  const validated = validateUserReadPath(rawPath.replaceAll("\\", "/"), {
    platform: process.platform,
  });
  if (!validated.ok) return [];
  // Defense-in-depth reserved/ignored segment backstop. The shared validator
  // rejects these today, and this stays near rg parsing because include globs
  // can out-vote CLI exclusions (last-match-wins).
  if (hasIgnoredSegment(validated.normalized)) return [];
  // Secret-floor backstop: even if a user include glob out-votes the
  // CLI exclusions, a secret-classified path never crosses to the renderer.
  // Read-aware: a mounted shared-with-me/<label>/.env classifies secret too.
  if (classifyEngineFilePathForRead(validated.normalized, process.platform).kind === "secret")
    return [];
  const submatches = Array.isArray(data.submatches) ? data.submatches : [];
  const line = rawLine.replace(/\r?\n$/, "");
  const lineBytes = Buffer.from(line, "utf8");
  // rg normally emits ordered, non-overlapping matches. Decode only the gap
  // since the last UTF-8 boundary, counting UTF-16 code units for slice().
  let previousByte = 0;
  let previousChar = 0;
  function charOffset(byte: number): number {
    if (lineBytes.length === line.length) return Math.min(byte, line.length);
    if (byte >= lineBytes.length) return line.length;
    // A prefix ending inside a code point includes a replacement character.
    // Keep that result out of the running count, just like a backwards lookup.
    if (byte < previousByte || (lineBytes[byte] & 0xc0) === 0x80) {
      return byteToCharOffset(line, lineBytes, byte);
    }
    previousChar += lineBytes.toString("utf8", previousByte, byte).length;
    previousByte = byte;
    return previousChar;
  }

  const entries: SearchResultEntry[] = [];
  for (const submatch of submatches as RgSubmatch[]) {
    if (typeof submatch !== "object" || submatch === null) continue;
    const { start, end } = submatch;
    if (typeof start !== "number" || typeof end !== "number") continue;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      continue;
    }
    const charStart = charOffset(start);
    const charEnd = charOffset(end);
    if (charStart >= line.length && line.length > 0) continue;
    let windowStart = 0;
    if (line.length > SEARCH_EVENT_MAX_PREVIEW_CHARS) {
      // Lead-in of ~1/3 keeps the match visible with context on both sides.
      windowStart = Math.max(0, charStart - Math.floor(SEARCH_EVENT_MAX_PREVIEW_CHARS / 3));
      windowStart = Math.min(windowStart, line.length - SEARCH_EVENT_MAX_PREVIEW_CHARS);
    }
    const preview = line.slice(windowStart, windowStart + SEARCH_EVENT_MAX_PREVIEW_CHARS);
    const matchStart = Math.max(0, Math.min(charStart - windowStart, preview.length));
    const matchEnd = Math.max(matchStart, Math.min(charEnd - windowStart, preview.length));
    entries.push({
      path: validated.normalized,
      line: lineNumber,
      column: charStart + 1,
      preview,
      matchStart,
      matchEnd,
    });
  }
  return entries;
}

export interface SearchHandle {
  searchId: string;
  settled: Promise<void>;
  kill(signal?: NodeJS.Signals): void;
}

export interface SearchExecution {
  readonly settled: Promise<void>;
  cancel(): Promise<void>;
}

// Spawns rg for one search and streams bounded batches to onBatch. The
// final batch always carries done:true (even on error/kill) so the renderer
// can settle its spinner. Batches flush at SEARCH_EVENT_MAX_ENTRIES or
// SEARCH_BATCH_FLUSH_MS, whichever first. Hitting SEARCH_MAX_TOTAL_MATCHES
// kills the child by its tracked handle and flags limitHit.
export function startRipgrepSearch(options: {
  rgPath: string;
  realRoot: string;
  searchId: string;
  request: WorkspaceSearchRequest;
  // Applied to normalized paths before entries affect batches or limits.
  allowPath?: (path: string) => boolean;
  onBatch: (batch: SearchBatch) => void;
}): SearchHandle {
  const { rgPath, realRoot, searchId, request, allowPath, onBatch } = options;
  // spawn with an argv ARRAY and shell:false (the default) — the query is
  // data, never shell input. cwd is the realpathed workspace root, so rg's
  // relative output paths are workspace-relative by construction.
  const child = spawn(rgPath, buildRipgrepArgs(request), {
    cwd: realRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let total = 0;
  let cancelled = false;
  let limitHit = false;
  let finished = false;
  let pending: SearchResultEntry[] = [];
  let flushTimer: NodeJS.Timeout | null = null;
  const settled = Promise.withResolvers<void>();

  function flush(done: boolean, notice?: string): void {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pending.length === 0 && !done) return;
    const entries = pending;
    pending = [];
    onBatch({ searchId, entries, done, limitHit, ...(notice ? { notice } : {}) });
  }

  function finish(code: number | null): void {
    if (finished) return;
    finished = true;
    // ripgrep exits with 1 for a successful search with no matches.
    const failed = !cancelled && !limitHit && code !== 0 && code !== 1;
    flush(
      true,
      failed ? "Search could not finish. Some matches may be missing. Try again." : undefined,
    );
    settled.resolve();
  }

  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (finished || limitHit) return;
    const data = parseRipgrepLine(line);
    if (!data) return;
    const entries = toSearchEntries(data);
    if (entries.length === 0 || (allowPath && !allowPath(entries[0].path))) {
      return;
    }
    // Flush inside the loop: one rg match event carries one entry per
    // submatch, and a long prose line against a short query can carry
    // hundreds — a batch must never exceed the contract's per-event entry
    // cap, no matter how many entries one line yields.
    for (const entry of entries) {
      if (total >= SEARCH_MAX_TOTAL_MATCHES) break;
      pending.push(entry);
      total += 1;
      if (pending.length >= SEARCH_EVENT_MAX_ENTRIES) flush(false);
    }
    if (total >= SEARCH_MAX_TOTAL_MATCHES) {
      limitHit = true;
      child.kill();
    }
    if (!flushTimer && pending.length > 0) {
      flushTimer = setTimeout(() => flush(false), SEARCH_BATCH_FLUSH_MS);
    }
  });
  // stderr is consumed and dropped (--no-ignore-messages already silences
  // ignore-file noise; permission errors on individual files are not results).
  child.stderr.resume();
  child.on("close", finish);
  child.on("error", () => finish(null));

  return {
    searchId,
    settled: settled.promise,
    kill: (signal = "SIGTERM") => {
      // Idempotent after exit. The registry starts with SIGTERM, then uses
      // SIGKILL if the child does not emit its final close event in time.
      cancelled = true;
      child.kill(signal);
    },
  };
}

async function settlesWithin(settled: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    void settled.then(done, done);
  });
}

async function terminateSearch(handle: SearchHandle): Promise<void> {
  handle.kill("SIGTERM");
  if (await settlesWithin(handle.settled, SEARCH_TERMINATION_GRACE_MS)) return;
  handle.kill("SIGKILL");
  await settlesWithin(handle.settled, SEARCH_TERMINATION_FINAL_MS);
}

// Tracks at most one active search per owner (an owner is a renderer
// webContents). Starting a new search for an owner kills its previous child
// by handle; cancel/dispose do the same. Electron-free so the lifecycle is
// unit-testable; main.ts adapts webContents ids and quit hooks onto it.
export function createSearchRegistry(deps: { rgPath: string; start?: typeof startRipgrepSearch }) {
  interface ActiveSearch {
    readonly handle: SearchHandle;
    readonly settled: Promise<void>;
    readonly completeTermination: () => void;
    termination?: Promise<void>;
  }
  const active = new Map<number, ActiveSearch>();
  const start = deps.start ?? startRipgrepSearch;
  const stopActive = async (ownerId: number, search: ActiveSearch): Promise<void> => {
    search.termination ??= (async () => {
      try {
        await terminateSearch(search.handle);
      } finally {
        search.completeTermination();
        if (active.get(ownerId) === search) active.delete(ownerId);
      }
    })();
    await search.termination;
  };

  return {
    // Containment of the root itself (resolveWorkspaceFile idiom, applied to
    // the root): realpath must resolve and must be a directory before any
    // child is spawned rooted there.
    async startSearch(
      ownerId: number,
      rootPath: string,
      searchId: string,
      request: WorkspaceSearchRequest,
      onBatch: (batch: SearchBatch) => void,
      options: {
        signal: AbortSignal;
        isCurrent: () => boolean;
        allowPath?: (path: string) => boolean;
      },
    ): Promise<SearchExecution | null> {
      const { signal, isCurrent, allowPath } = options;
      const realRoot = await realpath(rootPath);
      if (!(await stat(realRoot)).isDirectory()) {
        throw new Error("Workspace root is not a directory");
      }
      // Root validation is async. A renderer reload/newer generation can win
      // while it is in flight; the stale call must not kill or replace that
      // generation's active search when validation eventually finishes.
      if (!isCurrent() || signal.aborted) return null;
      const previous = active.get(ownerId);
      if (previous) {
        await stopActive(ownerId, previous);
        if (!isCurrent() || signal.aborted) return null;
      }
      let handle: SearchHandle | null = null;
      handle = start({
        rgPath: deps.rgPath,
        realRoot,
        searchId,
        request,
        allowPath,
        onBatch: (batch) => {
          const current = active.get(ownerId);
          if (signal.aborted || current?.handle !== handle) {
            return;
          }
          onBatch(batch);
        },
      });
      const onAbort = (): void => {
        const current = active.get(ownerId);
        if (current?.handle !== handle) {
          return;
        }
        void stopActive(ownerId, current);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      let entry!: ActiveSearch;
      const terminationComplete = Promise.withResolvers<void>();
      const settled = Promise.race([handle.settled, terminationComplete.promise]).finally(() => {
        signal.removeEventListener("abort", onAbort);
        if (active.get(ownerId) === entry) active.delete(ownerId);
      });
      entry = {
        handle,
        settled,
        completeTermination: terminationComplete.resolve,
      };
      active.set(ownerId, entry);
      if (signal.aborted) onAbort();
      return {
        settled,
        cancel: async () => {
          await stopActive(ownerId, entry);
        },
      };
    },
    async cancel(ownerId: number, searchId: string): Promise<void> {
      const activeSearch = active.get(ownerId);
      if (activeSearch?.handle.searchId === searchId) {
        await stopActive(ownerId, activeSearch);
      }
    },
    // Renderer went away (window closed / reloaded): kill its child.
    async disposeOwner(ownerId: number): Promise<void> {
      const activeSearch = active.get(ownerId);
      if (activeSearch) {
        await stopActive(ownerId, activeSearch);
      }
    },
    // App quit: kill every tracked child (and only those).
    async killAll(): Promise<void> {
      await Promise.all(
        [...active.entries()].map(async ([ownerId, search]) => {
          await stopActive(ownerId, search);
        }),
      );
    },
  };
}

export type SearchRegistry = ReturnType<typeof createSearchRegistry>;
